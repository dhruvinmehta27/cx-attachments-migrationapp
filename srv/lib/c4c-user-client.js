'use strict';

/**
 * Per-USER C4C access for the embedded attachments panel.
 *
 * Unlike srv/lib/c4c-client.js (which uses the technical-user destination
 * C4C_PROD_HARDCODED for bulk/background work), this module calls C4C through a
 * PRINCIPAL-PROPAGATION destination (OAuth2SAMLBearerAssertion) using the
 * logged-in user's JWT, so reads/uploads run AS that user and uploads are
 * attributed to them in C4C.
 *
 * It supports four object types, each with its own parent collection +
 * attachment navigation. Reads navigate from the parent; uploads POST to the
 * attachment collection (CSRF handled by the Cloud SDK's executeHttpRequest).
 */

// Reuse the existing OBO (On-Behalf-Of / principal-propagation) destination that
// the dashboard app and MCP already use: C4C_PRD_OBO
// (OAuth2SAMLBearerAssertion → https://my332854-sso.crm.ondemand.com, user
// mapped by email). Override with C4C_PP_DESTINATION per environment
// (e.g. C4C_QUA_OBO for the QA tenant).
const PP_DESTINATION = process.env.C4C_PP_DESTINATION || 'C4C_PRD_OBO';
// Local/standalone fallback: when there is no user JWT (dev/hybrid — no login),
// call C4C via the technical-user destination so the panel can be run and seen
// without the full OBO login. Production always has a JWT and uses OBO.
const TECH_DESTINATION = process.env.C4C_TECH_DESTINATION || 'C4C_PROD_HARDCODED';

const STD = '/sap/c4c/odata/v1/c4codataapi';
const ZRFQ = '/sap/c4c/odata/cust/v1/zrfq';

// Fields common to the standard attachment-folder collections.
const STD_FIELDS = ['ObjectID', 'ParentObjectID', 'Name', 'MimeType', 'DocumentLink',
  'TypeCodeText', 'SizeInkB', 'CreatedOn', 'CreatedBy'];

const TYPES = {
  account: {
    base: STD,
    parent: 'CorporateAccountCollection',
    nav: 'CorporateAccountAttachmentFolder',
    coll: 'CorporateAccountAttachmentFolderCollection',
    fields: STD_FIELDS,
  },
  opportunity: {
    base: STD,
    parent: 'OpportunityCollection',
    nav: 'OpportunityAttachmentFolder',
    coll: 'OpportunityAttachmentFolderCollection',
    fields: STD_FIELDS,
  },
  quote: {
    base: STD,
    parent: 'SalesQuoteCollection',
    nav: 'SalesQuoteAttachmentFolder',
    coll: 'SalesQuoteAttachmentFolderCollection',
    fields: STD_FIELDS,
  },
  rfq: {
    base: ZRFQ,
    parent: 'RFQRootCollection',
    nav: 'RFQAttachments',
    coll: 'RFQAttachmentsCollection',
    fields: ['ObjectID', 'ParentObjectID', 'RFQRootID', 'Name', 'MimeType', 'DocumentLink',
      'TypeCodeText', 'SizeInkB', 'CreatedOn', 'CreatedBy', 'Title'],
  },
};

function typeConfig(type) {
  const cfg = TYPES[String(type || '').toLowerCase()];
  if (!cfg) throw Object.assign(new Error(`Unknown object type: ${type}`), { statusCode: 400 });
  return cfg;
}

function rowsOf(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.value)) return data.value;
  if (data.d?.results) return data.d.results;
  if (data.d) return [data.d];
  return [];
}

function decodeBinary(binary) {
  if (binary == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(binary)) return binary;
  return Buffer.from(String(binary), 'base64');
}

/** Low-level C4C call. With a user JWT → OBO (principal propagation); without
 *  one (local/standalone) → the technical-user destination. */
async function call(jwt, { method, url, data, headers }) {
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const destination = jwt
    ? { destinationName: PP_DESTINATION, jwt }
    : { destinationName: TECH_DESTINATION };
  return executeHttpRequest(
    destination,
    {
      method,
      url,
      data,
      headers: { Accept: 'application/json', ...(headers || {}) },
    },
    // Let the SDK fetch a CSRF token for modifying requests automatically.
    { fetchCsrfToken: method && method.toUpperCase() !== 'GET' }
  );
}

/**
 * List a record's attachments by navigating from its parent. Pages through the
 * collection so the full set is returned.
 * @param {string} jwt       the logged-in user's token
 * @param {string} type      account | opportunity | quote | rfq
 * @param {string} parentId  the parent record's C4C ObjectID
 */
async function listAttachments(jwt, type, parentId, { onlyIDs, includeBinary } = {}) {
  const cfg = typeConfig(type);
  const fields = includeBinary ? [...cfg.fields, 'Binary'] : cfg.fields;
  const base =
    `${cfg.base}/${cfg.parent}('${encodeURIComponent(parentId)}')/${cfg.nav}` +
    `?$format=json&$select=${fields.join(',')}`;
  const pageSize = 500;
  let rows = [];
  for (let skip = 0; ; skip += pageSize) {
    const res = await call(jwt, { method: 'GET', url: `${base}&$top=${pageSize}&$skip=${skip}` });
    const page = rowsOf(res.data);
    rows = rows.concat(page);
    if (page.length < pageSize) break;
  }
  if (onlyIDs?.length) rows = rows.filter(r => onlyIDs.includes(r.ObjectID));
  return rows;
}

/** Read one attachment (optionally with its binary) via the parent navigation. */
async function getAttachment(jwt, type, parentId, attachmentId, { includeBinary } = {}) {
  const [row] = await listAttachments(jwt, type, parentId, { onlyIDs: [attachmentId], includeBinary });
  return row || null;
}

/**
 * Upload a new attachment to a record. POSTs to the attachment collection with
 * the parent key set (the same key-addressed shape deletes require). Falls back
 * to posting through the parent navigation if the root POST is rejected.
 * @returns {Promise<object>} the created attachment row (incl. new ObjectID)
 */
async function uploadAttachment(jwt, type, parentId, { name, mimeType, buffer }) {
  const cfg = typeConfig(type);
  const body = {
    ParentObjectID: parentId,
    Name: name,
    Binary: Buffer.isBuffer(buffer) ? buffer.toString('base64') : String(buffer || ''),
  };
  if (mimeType) body.MimeType = mimeType;

  try {
    const res = await call(jwt, {
      method: 'POST',
      url: `${cfg.base}/${cfg.coll}?$format=json`,
      data: body,
      headers: { 'Content-Type': 'application/json' },
    });
    return rowsOf(res.data)[0] || res.data?.d || res.data || {};
  } catch (e) {
    // If the root POST isn't supported, try creating through the navigation.
    const status = e?.response?.status || e?.status;
    if (status && status !== 400) throw e;
    const res = await call(jwt, {
      method: 'POST',
      url: `${cfg.base}/${cfg.parent}('${encodeURIComponent(parentId)}')/${cfg.nav}?$format=json`,
      data: { Name: name, Binary: body.Binary, ...(mimeType ? { MimeType: mimeType } : {}) },
      headers: { 'Content-Type': 'application/json' },
    });
    return rowsOf(res.data)[0] || res.data?.d || res.data || {};
  }
}

module.exports = {
  TYPES,
  typeConfig,
  listAttachments,
  getAttachment,
  uploadAttachment,
  decodeBinary,
  _internals: { rowsOf, call },
};
