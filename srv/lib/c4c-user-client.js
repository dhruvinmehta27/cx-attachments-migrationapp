'use strict';

/**
 * Per-USER C4C access for the embedded attachments panel, via the SAME Azure AD
 * OBO flow the dashboard app uses (CX_MCP_DATA/cx-dashboard-api).
 *
 * Auth chain (NO XSUAA exchange):
 *   Azure AD access token (from MSAL in the browser, raw/unchanged)
 *     → X-user-token header to the BTP Destination Service
 *     → Destination C4C_PRD_OBO validates it (Azure AD JWKS), builds+signs a
 *       SAML assertion, exchanges it at C4C's OAuth token endpoint
 *     → returns a user-scoped C4C token in authTokens[0].value
 *     → we call C4C OData directly with that token, AS the real user.
 *
 * This replaces the earlier (wrong) executeHttpRequest({jwt}) approach that
 * passed an XSUAA token and failed with "Failed to build headers".
 */

const OBO_DESTINATION = process.env.C4C_PP_DESTINATION || 'C4C_PRD_OBO';

const STD = '/sap/c4c/odata/v1/c4codataapi';
const ZRFQ = '/sap/c4c/odata/cust/v1/zrfq';

const STD_FIELDS = ['ObjectID', 'ParentObjectID', 'Name', 'MimeType', 'DocumentLink',
  'TypeCodeText', 'SizeInkB', 'CreatedOn', 'CreatedBy'];

const TYPES = {
  account: { base: STD, parent: 'CorporateAccountCollection', nav: 'CorporateAccountAttachmentFolder', coll: 'CorporateAccountAttachmentFolderCollection', fields: STD_FIELDS },
  opportunity: { base: STD, parent: 'OpportunityCollection', nav: 'OpportunityAttachmentFolder', coll: 'OpportunityAttachmentFolderCollection', fields: STD_FIELDS },
  quote: { base: STD, parent: 'SalesQuoteCollection', nav: 'SalesQuoteAttachmentFolder', coll: 'SalesQuoteAttachmentFolderCollection', fields: STD_FIELDS },
  rfq: { base: ZRFQ, parent: 'RFQRootCollection', nav: 'RFQAttachments', coll: 'RFQAttachmentsCollection',
    fields: ['ObjectID', 'ParentObjectID', 'RFQRootID', 'Name', 'MimeType', 'DocumentLink', 'TypeCodeText', 'SizeInkB', 'CreatedOn', 'CreatedBy', 'Title'] },
};

function typeConfig(type) {
  const cfg = TYPES[String(type || '').toLowerCase()];
  if (!cfg) throw Object.assign(new Error(`Unknown object type: ${type}`), { statusCode: 400 });
  return cfg;
}

// ---- Destination Service (OBO) --------------------------------------------

function destinationServiceCredentials() {
  const vcap = JSON.parse(process.env.VCAP_SERVICES || '{}');
  const binding = (vcap.destination || vcap.Destination || [])[0];
  if (!binding || !binding.credentials) {
    throw new Error('Destination service binding not found in VCAP_SERVICES');
  }
  return binding.credentials;
}

// client_credentials token for the Destination Service itself (cacheable).
let svcToken = null;
async function fetchDestinationServiceToken() {
  if (svcToken && Date.now() < svcToken.expiresAt - 60_000) return svcToken.token;
  const creds = destinationServiceCredentials();
  const res = await fetch(`${creds.url.replace(/\/$/, '')}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: creds.clientid, client_secret: creds.clientsecret }),
  });
  if (!res.ok) throw new Error(`Destination service token failed (HTTP ${res.status})`);
  const data = await res.json();
  svcToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return svcToken.token;
}

/**
 * Resolve C4C_PRD_OBO for the given user: pass the raw Azure AD token as
 * X-user-token; the Destination Service returns the config plus a user-scoped
 * C4C token in authTokens[0]. Returns { base, authHeader }.
 */
async function getDestination(userJwt) {
  const creds = destinationServiceCredentials();
  const tok = await fetchDestinationServiceToken();
  const res = await fetch(
    `${creds.uri.replace(/\/$/, '')}/destination-configuration/v1/destinations/${OBO_DESTINATION}`,
    { headers: { Authorization: `Bearer ${tok}`, 'X-user-token': userJwt } }
  );
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    throw Object.assign(new Error(`Destination lookup '${OBO_DESTINATION}' failed (HTTP ${res.status}): ${body}`), { statusCode: res.status });
  }
  const dest = await res.json();
  const authToken = dest.authTokens && dest.authTokens[0];
  if (authToken?.error) {
    if (/expired/i.test(authToken.error)) throw Object.assign(new Error('Your session has expired. Please sign in again.'), { statusCode: 401 });
    throw Object.assign(new Error(`Authentication error: ${authToken.error}`), { statusCode: 403 });
  }
  if (!authToken?.value) throw new Error(`No auth token returned from destination ${OBO_DESTINATION}`);
  return {
    base: (dest.destinationConfiguration?.URL || '').replace(/\/+$/, ''),
    authHeader: `${authToken.type || 'Bearer'} ${authToken.value}`,
  };
}

// ---- C4C OData calls as the user ------------------------------------------

function rowsOf(data) {
  if (!data) return [];
  if (data.d?.results) return data.d.results;
  if (data.d) return [data.d];
  if (Array.isArray(data.value)) return data.value;
  if (Array.isArray(data)) return data;
  return [];
}

function decodeBinary(binary) {
  if (binary == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(binary)) return binary;
  return Buffer.from(String(binary), 'base64');
}

async function c4cGet(dest, path) {
  const res = await fetch(`${dest.base}${path}`, { headers: { Authorization: dest.authHeader, Accept: 'application/json' } });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    throw Object.assign(new Error(`C4C GET ${path} failed (HTTP ${res.status}): ${body}`), { statusCode: res.status });
  }
  return res.json();
}

/** Fetch a CSRF token + cookies for a write, using the user's OBO auth header. */
async function c4cCsrf(dest, servicePath) {
  const res = await fetch(`${dest.base}${servicePath}/`, {
    headers: { Authorization: dest.authHeader, 'x-csrf-token': 'fetch', Accept: 'application/json' },
  });
  const token = res.headers.get('x-csrf-token') || '';
  const cookies = (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')])
    .filter(Boolean).map(c => String(c).split(';')[0]).join('; ');
  return { token, cookies };
}

async function listAttachments(userJwt, type, parentId, { onlyIDs, includeBinary } = {}) {
  const cfg = typeConfig(type);
  const dest = await getDestination(userJwt);
  const fields = includeBinary ? [...cfg.fields, 'Binary'] : cfg.fields;
  const base = `${cfg.base}/${cfg.parent}('${encodeURIComponent(parentId)}')/${cfg.nav}?$format=json&$select=${fields.join(',')}`;
  const pageSize = 500;
  let rows = [];
  for (let skip = 0; ; skip += pageSize) {
    const data = await c4cGet(dest, `${base}&$top=${pageSize}&$skip=${skip}`);
    const page = rowsOf(data);
    rows = rows.concat(page);
    if (page.length < pageSize) break;
  }
  if (onlyIDs?.length) rows = rows.filter(r => onlyIDs.includes(r.ObjectID));
  return rows;
}

async function getAttachment(userJwt, type, parentId, attachmentId, { includeBinary } = {}) {
  const [row] = await listAttachments(userJwt, type, parentId, { onlyIDs: [attachmentId], includeBinary });
  return row || null;
}

async function uploadAttachment(userJwt, type, parentId, { name, buffer, typeCode } = {}) {
  const cfg = typeConfig(type);
  const dest = await getDestination(userJwt);
  const b64 = Buffer.isBuffer(buffer) ? buffer.toString('base64') : String(buffer || '');
  const body = { ParentObjectID: parentId, Name: name, Binary: b64 };
  // Document type so the attachment shows in C4C's native Attachments tab.
  // Use the type the user picked; else the default (10001 = Standard
  // Attachment). Not set for the custom RFQ service.
  if (String(type).toLowerCase() !== 'rfq') {
    body.TypeCode = (typeCode && String(typeCode).trim()) || process.env.C4C_ATTACHMENT_TYPECODE || '10001';
  }
  const { token, cookies } = await c4cCsrf(dest, cfg.base);
  const res = await fetch(`${dest.base}${cfg.base}/${cfg.coll}`, {
    method: 'POST',
    headers: {
      Authorization: dest.authHeader,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(token ? { 'x-csrf-token': token } : {}),
      ...(cookies ? { Cookie: cookies } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 500);
    throw Object.assign(new Error(`C4C create attachment failed (HTTP ${res.status}): ${body}`), { statusCode: res.status });
  }
  return rowsOf(await res.json())[0] || {};
}

// The parent collection's human-readable key field, per object type. Used to
// resolve a business id (e.g. an Account number) to the C4C ObjectID (UUID),
// since C4C mashup ports expose the business id, not the ObjectID.
const KEY_FIELD = { account: 'AccountID', opportunity: 'ID', quote: 'ID', rfq: 'ID' };

async function resolveObjectId(userJwt, type, externalId) {
  const t = String(type || '').toLowerCase();
  const cfg = typeConfig(t);
  const field = KEY_FIELD[t] || 'ID';
  const dest = await getDestination(userJwt);
  const safe = String(externalId).replace(/'/g, "''");
  const url = `${dest.base}${cfg.base}/${cfg.parent}?$top=1&$select=ObjectID&$format=json&$filter=${encodeURIComponent(field + " eq '" + safe + "'")}`;
  const res = await fetch(url, { headers: { Authorization: dest.authHeader, Accept: 'application/json' } });
  if (!res.ok) {
    const b = (await res.text()).slice(0, 300);
    throw Object.assign(new Error(`Resolve ${t} id failed (HTTP ${res.status}): ${b}`), { statusCode: res.status });
  }
  const rows = rowsOf(await res.json());
  return (rows[0] && rows[0].ObjectID) || null;
}

// Delete one attachment (key-addressed on the folder collection), as the user.
async function deleteAttachment(userJwt, type, parentId, attachmentId) {
  const cfg = typeConfig(type);
  const dest = await getDestination(userJwt);
  const { token, cookies } = await c4cCsrf(dest, cfg.base);
  const url = `${dest.base}${cfg.base}/${cfg.coll}('${encodeURIComponent(attachmentId)}')`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: {
      Authorization: dest.authHeader,
      Accept: 'application/json',
      ...(token ? { 'x-csrf-token': token } : {}),
      ...(cookies ? { Cookie: cookies } : {}),
    },
  });
  if (!res.ok && res.status !== 404) {
    const body = (await res.text()).slice(0, 500);
    // A row that's already gone is a success for our purposes.
    if (!/does not exist/i.test(body)) {
      throw Object.assign(new Error(`C4C delete attachment failed (HTTP ${res.status}): ${body}`), { statusCode: res.status });
    }
  }
  return true;
}

module.exports = {
  TYPES,
  typeConfig,
  listAttachments,
  getAttachment,
  uploadAttachment,
  deleteAttachment,
  resolveObjectId,
  decodeBinary,
  _internals: { getDestination, rowsOf },
};
