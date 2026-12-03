const cds = require('@sap/cds');
const { Readable } = require('stream');
const c4c = require('./lib/c4c-client');
const target = require('./lib/target-client');
const { parseAccountIDs, buildAccountFilter, resolveAccountList, countQueryAccounts } = require('./lib/query-accounts');
const { applyQuery } = require('./lib/attach-query');

const DOWNLOAD_BATCH_SIZE = 500;

// Persistence-level entities (not the @readonly service projections), so they
// can be written from within the action handlers.
const DB_JOBS = 'cx.migration.MigrationJobs';
const DB_ITEMS = 'cx.migration.MigrationItems';
const DB_QUERIES = 'cx.migration.SavedQueries';

// Interim "no database" mode: when no persistent DB is provisioned yet, the app
// still browses C4C and serves downloads/deletes, but anything that needs to be
// stored (saving queries, recording migration jobs) is refused with a clear
// message instead of silently writing to throwaway in-memory storage.
const PERSISTENCE_DISABLED = process.env.PERSISTENCE_DISABLED === 'true';

// Public (no-authentication) mode: the app is reachable by anyone with the URL,
// so every data-changing operation — above all the C4C deletes — is refused.
// Browsing and downloads stay available. Unset this when auth is restored.
const PUBLIC_NO_AUTH = process.env.PUBLIC_NO_AUTH === 'true';
const NO_DB_MSG =
  'No database is provisioned yet, so this cannot be saved. Browsing accounts, ' +
  'downloading attachments and deleting them in C4C all work; saving queries and ' +
  'running migrations will be available once a database (HANA) is connected.';

/** Convert a C4C OData v2 date ("/Date(ms[+offset])/") into an ISO timestamp. */
function parseC4CDate(v) {
  if (v == null) return null;
  const m = /\/Date\((-?\d+)([+-]\d+)?\)\//.exec(String(v));
  if (m) return new Date(Number(m[1])).toISOString();
  const d = new Date(v);
  return isNaN(d) ? null : d.toISOString();
}

/** Map a raw C4C account row onto the MigrationService.Accounts element names. */
function toAccount(r) {
  return {
    ID: r.ObjectID,
    accountID: r.AccountID?.trim(),
    name: r.Name,
    role: r.RoleCodeText,
    lifeCycleStatus: r.LifeCycleStatusCode,
    city: r.City,
    country: r.CountryCode,
    changedAt: parseC4CDate(r.EntityLastChangedOn),
    salesOrg: null,
    downloadUrl: r.ObjectID ? `/migration/download/account/${r.ObjectID}` : null,
    downloadLabel: 'Download attachments (ZIP)'
  };
}

/** Find the equality value for a field anywhere in a (possibly nested) CQN where. */
function findFilterValue(where, field) {
  if (!Array.isArray(where)) return undefined;
  for (let i = 0; i < where.length; i++) {
    const t = where[i];
    if (t?.xpr) {
      const v = findFilterValue(t.xpr, field);
      if (v !== undefined) return v;
    }
    if (t?.ref?.at(-1) === field && where[i + 1] === '=' && where[i + 2]?.val !== undefined) {
      return where[i + 2].val;
    }
  }
  return undefined;
}

/** Map a raw C4C attachment row onto the MigrationService.Attachments element names. */
function toAttachment(r) {
  return {
    ID: r.ObjectID,
    accountObjectID: r.ParentObjectID,
    accountID: r.AccountID?.trim(),
    fileName: r.Name,
    mimeType: r.MimeType,
    fileSizeKB: r.SizeInkB != null ? Number(r.SizeInkB) : null,
    category: r.CategoryCode,
    documentType: r.TypeCodeText,
    documentLink: r.DocumentLink,
    createdAt: parseC4CDate(r.CreatedOn),
    createdBy: r.CreatedBy,
    // Link the Fiori file-name cell to the streamed content of this attachment.
    downloadUrl: `/migration/Accounts('${r.ParentObjectID}')/attachments('${r.ObjectID}')/content`
  };
}

/** Map a raw C4C RFQ row onto the MigrationService.RFQs element names. */
function toRFQ(r) {
  return {
    ObjectID: r.ObjectID,
    rfqID: r.ID,
    name: r.Name,
    status: r.RFQStatusText,
    rfqType: r.RFQTypeText,
    accountID: r.Account,
    accountName: r.AccountName,
    supplierID: r.SupplierID,
    supplierName: r.SupplierName,
    owner: r.OwnerName,
    attachmentCount: r.NoOfAttachments != null ? Number(r.NoOfAttachments) : null,
    createdAt: parseC4CDate(r.CreationDateTime),
    changedAt: parseC4CDate(r.LastChangeDateTime),
    downloadUrl: r.ObjectID ? `/migration/download/rfq/${r.ObjectID}` : null,
    downloadLabel: 'Download attachments (ZIP)'
  };
}

/**
 * Collect every `<field> = <val>` value appearing anywhere in a CQN `where`
 * (recursing into xpr groups), regardless of how it is combined with other
 * conditions. Used to catch the huge multi-value RFQ-ID filter that C4C's
 * custom service 500s on — even when it's ANDed with other filters.
 */
function collectEqualityValues(where, field) {
  const out = [];
  const walk = (tokens) => {
    if (!Array.isArray(tokens)) return;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t && t.xpr) { walk(t.xpr); continue; }
      if (t && t.ref && t.ref[t.ref.length - 1] === field) {
        const op = tokens[i + 1], val = tokens[i + 2];
        if ((op === '=' || op === 'eq') && val && ('val' in val)) out.push(val.val);
      }
    }
  };
  walk(where);
  return out.length ? out : null;
}

/**
 * Rewrite the virtual `hasAttachments` filter into a real condition on
 * `attachmentCount` (which maps to C4C NoOfAttachments), recursively through
 * xpr groups. `hasAttachments = true` -> attachmentCount > 0; false -> = 0.
 */
function rewriteHasAttachments(where) {
  if (!Array.isArray(where)) return where;
  const out = [];
  for (let i = 0; i < where.length; i++) {
    const t = where[i];
    if (t && t.xpr) { out.push({ ...t, xpr: rewriteHasAttachments(t.xpr) }); continue; }
    if (t && t.ref && t.ref[t.ref.length - 1] === 'hasAttachments') {
      const val = where[i + 2];
      const truthy = val && ('val' in val) ? !!val.val : true;
      out.push({ ref: ['attachmentCount'] }, truthy ? '>' : '=', { val: 0 });
      i += 2;
      continue;
    }
    out.push(t);
  }
  return out;
}

/** Map a raw C4C RFQ-attachment row onto the MigrationService.RFQAttachments element names. */
function toRFQAttachment(r) {
  return {
    ID: r.ObjectID,
    rfqObjectID: r.ParentObjectID,
    rfqID: r.RFQRootID,
    fileName: r.Name,
    mimeType: r.MimeType,
    fileSizeKB: r.SizeInkB != null ? Number(r.SizeInkB) : null,
    category: r.CategoryCodeText,
    documentType: r.TypeCodeText,
    documentLink: r.DocumentLink,
    createdAt: parseC4CDate(r.CreatedOn),
    createdBy: r.CreatedBy,
    // Link the Fiori file-name cell to the streamed content of this attachment.
    downloadUrl: `/migration/RFQs('${r.ParentObjectID}')/attachments('${r.ObjectID}')/content`
  };
}

/** Resolve the parent RFQ ObjectID from the request path or filter. */
function parentRFQID(req) {
  for (const p of req.params || []) {
    const v = (p && typeof p === 'object') ? (p.ObjectID ?? p.ID) : p;
    if (typeof v === 'string') return v;
  }
  const where = req.query?.SELECT?.where;
  if (Array.isArray(where)) {
    for (let i = 0; i + 2 < where.length; i++) {
      if (where[i]?.ref?.at(-1) === 'rfqObjectID' && where[i + 1] === '=') {
        return where[i + 2]?.val;
      }
    }
  }
  return undefined;
}

/**
 * True when this READ is the attachments navigation (/Accounts(id)/attachments...).
 * CAP dispatches navigation reads to the PARENT (Accounts) handler - never the
 * Attachments handler - because Accounts has a custom .on('READ'), so the nav
 * can't be auto-resolved. We therefore serve attachments from the Accounts
 * handler.
 */
function isAttachmentsNav(req) {
  const ref = req.query?.SELECT?.from?.ref;
  return Array.isArray(ref)
    && ref[ref.length - 1] === 'attachments'
    && String(ref[0]?.id || '').endsWith('.Accounts');
}

/**
 * Translate the raw OData system query options (which CAP drops from the CQN on
 * a navigation read - see isAttachmentsNav) into the small SELECT shape that
 * applyQuery understands: $orderby -> orderBy, $top/$skip -> limit, $search.
 * ($filter column filters are not translated here - the toolbar search covers
 * the common case.)
 */
function odataOptsToSelect(raw = {}) {
  const sel = {};
  if (raw.$orderby) {
    sel.orderBy = String(raw.$orderby).split(',').map((s) => {
      const [field, dir] = s.trim().split(/\s+/);
      return { ref: [field], sort: (dir || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc' };
    }).filter((o) => o.ref[0]);
  }
  const top = raw.$top != null ? Number(raw.$top) : undefined;
  const skip = raw.$skip != null ? Number(raw.$skip) : undefined;
  if (Number.isFinite(top) || Number.isFinite(skip)) {
    sel.limit = {};
    if (Number.isFinite(top)) sel.limit.rows = { val: top };
    if (Number.isFinite(skip)) sel.limit.offset = { val: skip };
  }
  if (raw.$search) sel.search = String(raw.$search).replace(/^"(.*)"$/, '$1');
  return sel;
}

/** Resolve the parent account ObjectID from the request path or filter. */
function parentAccountID(req) {
  // Navigation read: /Accounts(<id>)/attachments[(<attId>)]
  for (const p of req.params || []) {
    const v = p?.ID ?? p;
    if (typeof v === 'string') return v;
  }
  // Flat read with a filter on the foreign key: /Attachments?$filter=accountObjectID eq '<id>'
  const where = req.query?.SELECT?.where;
  if (Array.isArray(where)) {
    for (let i = 0; i + 2 < where.length; i++) {
      if (where[i]?.ref?.at(-1) === 'accountObjectID' && where[i + 1] === '=') {
        return where[i + 2]?.val;
      }
    }
  }
  return undefined;
}

module.exports = class MigrationService extends cds.ApplicationService {
  async init() {
    // No-database mode: block every operation that would need to persist, with a
    // clear message. Live (C4C-backed) reads, downloads and deletes are untouched.
    if (PERSISTENCE_DISABLED) {
      const refuse = (req) => req.reject(503, NO_DB_MSG);
      // Block anything that isn't a read on the persisted entity and its draft
      // sibling (covers CRUD + the whole draft choreography), plus the migration
      // actions that record jobs. Live C4C reads and downloads are untouched.
      const refuseWrites = (req) => { if (req.event !== 'READ') return refuse(req); };
      const SavedQueries = this.entities.SavedQueries;
      this.before('*', SavedQueries, refuseWrites);
      if (SavedQueries.drafts) this.before('*', SavedQueries.drafts, refuseWrites);
      this.before('migrateAttachments', 'Accounts', refuse);
      this.before('migrate', 'Attachments', refuse);
    }

    // Public mode: refuse the bulk MIGRATION operations (large, irreversible
    // movements to the target endpoint) so an anonymous visitor can't trigger
    // them. Per-attachment Delete is allowed so files can be managed/cleaned up
    // (incl. attachments that aren't visible in C4C's native tab). NOTE: this
    // makes Delete a public endpoint until the app is locked down with IAS.
    if (PUBLIC_NO_AUTH) {
      const refusePublic = (req) => req.reject(403, 'This action is disabled while the app is public (read-only).');
      this.before('migrate', 'Attachments', refusePublic);
      this.before('migrateAttachments', 'Accounts', refusePublic);
      this.before('runMigration', 'SavedQueries', refusePublic);
    }

    // Populate the per-account / per-query download links (URL + visible text).
    this.after('READ', 'Accounts', (rows, req) => {
      // Skip the attachments navigation: those rows are attachments (already
      // carrying their own per-file content downloadUrl from toAttachment), not
      // accounts, so they must not be given the account ZIP-download link.
      if (isAttachmentsNav(req)) return;
      for (const r of [].concat(rows || [])) {
        if (!r?.ID) continue;
        r.downloadUrl = `/migration/download/account/${r.ID}`;
        r.downloadLabel = 'Download attachments (ZIP)';
      }
    });
    this.after('READ', 'SavedQueries', (rows) => {
      for (const r of [].concat(rows || [])) {
        if (!r?.ID) continue;
        r.downloadUrl = `/migration/download/query/${r.ID}`;
        r.downloadLabel = 'Download (ZIP, folder per account)';
      }
    });
    this.after('READ', 'RFQs', (rows) => {
      for (const r of [].concat(rows || [])) {
        if (!r?.ObjectID) continue;
        r.downloadUrl = `/migration/download/rfq/${r.ObjectID}`;
        r.downloadLabel = 'Download attachments (ZIP)';
      }
    });

    // Compute the download batches for a saved query (~500 accounts each).
    this.on('READ', 'DownloadBatches', async (req) => {
      const queryID = req.params?.[0]?.ID || req.params?.[0] || findFilterValue(req.query.SELECT?.where, 'queryID');
      if (!queryID) return [];
      const q = await cds.run(SELECT.one.from(DB_QUERIES).where({ ID: queryID }));
      if (!q) return [];
      const total = await countQueryAccounts(q);
      const numBatches = Math.max(1, Math.ceil(total / DOWNLOAD_BATCH_SIZE));
      const rows = [];
      for (let i = 0; i < numBatches; i++) {
        const from = i * DOWNLOAD_BATCH_SIZE + 1;
        const to = Math.min((i + 1) * DOWNLOAD_BATCH_SIZE, total);
        rows.push({
          queryID,
          batchNo: i + 1,
          batchLabel: `Batch ${i + 1} of ${numBatches} (accounts ${from}–${to})`,
          accountCount: to - from + 1,
          downloadUrl: `/migration/download/query/${queryID}/batch/${i}?size=${DOWNLOAD_BATCH_SIZE}`,
          downloadLabel: 'Download batch (ZIP)'
        });
      }
      return rows;
    });

    // ---- Reads of the remote (C4C) entities ---------------------------
    // Accounts come straight from the C4C account collection, except when the
    // virtual Sales Organization filter is used - then we resolve the matching
    // accounts via the sales-data collection and return those.
    this.on('READ', 'Accounts', async (req) => {
      // Attachments are reached only by navigating from their account, and CAP
      // routes that navigation here (not to the Attachments handler). Serve the
      // LIST case through the in-memory query so sort / search / paging work;
      // single-attachment and media-content reads fall through to C4C unchanged.
      if (isAttachmentsNav(req)) {
        const single = (req.params?.length ?? 0) >= 2;
        const cols = req.query?.SELECT?.columns;
        const wantsContent = Array.isArray(cols) && cols.some((c) => c.ref?.at(-1) === 'content');
        if (!single && !wantsContent) {
          const accountObjectID = req.params?.[0]?.ID ?? req.params?.[0];
          const rawOpts = req._?.req?.query || req.req?.query || req._?.odataReq?.query || {};
          cds.log('attach').info('attachments LIST nav', {
            account: accountObjectID,
            orderby: rawOpts.$orderby,
            top: rawOpts.$top,
            skip: rawOpts.$skip,
            search: rawOpts.$search,
          });
          const all = (await c4c.listAttachments(accountObjectID)).map(toAttachment);
          const { rows, count } = applyQuery(all, odataOptsToSelect(rawOpts), ['accountObjectID']);
          rows.$count = count;
          return rows;
        }
        // single / content: let the C4C navigation forwarding below handle it.
      }

      const salesOrg = findFilterValue(req.query.SELECT?.where, 'salesOrg');
      if (salesOrg) {
        // Fetch only the requested page of accounts in this sales org.
        const offset = req.query.SELECT?.limit?.offset?.val ?? 0;
        const top = req.query.SELECT?.limit?.rows?.val ?? 50;
        const wantCount = !!req.query.SELECT?.count;
        const { parentIDs, count } = await c4c.salesOrgAccountPage(salesOrg, { skip: offset, top, withCount: wantCount });
        const rows = parentIDs.length ? (await c4c.findAccountsByObjectIDs(parentIDs)).map(toAccount) : [];
        if (wantCount && Number.isFinite(count)) rows.$count = count;  // let the list report page correctly
        return rows;
      }
      const C4C = await cds.connect.to('C4C_ODATA');
      return C4C.run(req.query);
    });

    // Attachments are only reachable by navigating from their account, so
    // they must be read in the context of an account.
    this.on('READ', 'Attachments', async (req) => {
      const accountObjectID = parentAccountID(req);
      if (!accountObjectID) {
        return req.reject(400, 'Attachments can only be read in the context of an account.');
      }
      // Two path keys => /Accounts(<id>)/attachments(<attId>) (single attachment).
      const single = (req.params?.length ?? 0) >= 2;

      // Media stream request: /Accounts(<id>)/attachments(<attId>)/content
      const cols = req.query?.SELECT?.columns;
      const wantsContent = Array.isArray(cols) && cols.some(c => c.ref?.at(-1) === 'content');
      if (wantsContent && single) {
        const att = await c4c.getAttachment(accountObjectID, req.params.at(-1).ID, { includeBinary: true });
        if (!att) return req.reject(404, 'Attachment not found in C4C.');
        return {
          value: Readable.from(c4c.decodeBinary(att.Binary)),
          $mediaContentType: att.MimeType || 'application/octet-stream',
          $mediaContentDispositionFilename: att.Name,
          $mediaContentDispositionType: 'inline'
        };
      }

      const onlyIDs = single ? [req.params.at(-1).ID] : undefined;
      if (single) {
        const rows = await c4c.listAttachments(accountObjectID, { onlyIDs });
        return rows.map(toAttachment)[0] ?? null;
      }

      // List: fetch all of the account's attachments, then apply the Fiori query
      // (toolbar search, column filters, sort, paging) in memory and return the
      // filtered total so the header count and "More" paging are both correct.
      const all = (await c4c.listAttachments(accountObjectID)).map(toAttachment);
      const { rows, count } = applyQuery(all, req.query.SELECT, ['accountObjectID']);
      rows.$count = count;
      return rows;
    });

    // RFQs are delegated to the custom C4C RFQ collection so paging/filter/sort
    // happen server-side (only the requested page is fetched — never the whole
    // collection, which would exhaust memory). The projection keeps the key as
    // ObjectID (not renamed to ID) so it never collides with the remote's own
    // `ID` field. The custom service has no free-text search, so a $search is
    // stripped to avoid a 500.
    this.on('READ', 'RFQs', async (req) => {
      const RFQ = await cds.connect.to('C4C_RFQ');
      if (req.query?.SELECT?.search) delete req.query.SELECT.search;
      if (req.query?.SELECT?.where) {
        req.query.SELECT.where = rewriteHasAttachments(req.query.SELECT.where);
      }

      // A very large multi-value RFQ-ID filter (e.g. a pasted list / select-all,
      // possibly ANDed with other filters like attachment count) makes C4C's
      // custom service return 500. Fetch the matching RFQs in small chunks, then
      // apply the full filter (incl. attachment count), sort and page in memory.
      const ids = collectEqualityValues(req.query.SELECT?.where, 'rfqID');
      if (ids && ids.length > 30) {
        const all = (await c4c.listRFQsByIDs(ids)).map(toRFQ);
        const { rows, count } = applyQuery(all, req.query.SELECT, []);
        rows.$count = count;
        return rows;
      }

      return RFQ.run(req.query);
    });

    // RFQ attachments are only reachable by navigating from their RFQ.
    this.on('READ', 'RFQAttachments', async (req) => {
      const rfqObjectID = parentRFQID(req);
      if (!rfqObjectID) {
        return req.reject(400, 'RFQ attachments can only be read in the context of an RFQ.');
      }
      const single = (req.params?.length ?? 0) >= 2;

      // Media stream request: /RFQs(<id>)/attachments(<attId>)/content
      const cols = req.query?.SELECT?.columns;
      const wantsContent = Array.isArray(cols) && cols.some(c => c.ref?.at(-1) === 'content');
      if (wantsContent && single) {
        const att = await c4c.getRFQAttachment(rfqObjectID, req.params.at(-1).ID, { includeBinary: true });
        if (!att) return req.reject(404, 'Attachment not found in C4C.');
        return {
          value: Readable.from(c4c.decodeBinary(att.Binary)),
          $mediaContentType: att.MimeType || 'application/octet-stream',
          $mediaContentDispositionFilename: att.Name,
          $mediaContentDispositionType: 'inline'
        };
      }

      if (single) {
        const rows = await c4c.listRFQAttachments(rfqObjectID, { onlyIDs: [req.params.at(-1).ID] });
        return rows.map(toRFQAttachment)[0] ?? null;
      }

      // List: fetch all of the RFQ's attachments, then apply the Fiori query
      // (search, column filters, sort, paging) in memory and return the count.
      const all = (await c4c.listRFQAttachments(rfqObjectID)).map(toRFQAttachment);
      const { rows, count } = applyQuery(all, req.query.SELECT, ['rfqObjectID']);
      rows.$count = count;
      return rows;
    });

    // Bound action on Accounts: migrate ALL attachments of the account.
    // Invoked per selected account when run from the list report.
    this.on('migrateAttachments', 'Accounts', async (req) => {
      const accountObjectID = req.params.at(-1)?.ID || req.params.at(-1);
      const { targetEndpoint } = req.data;

      const account = await c4c.getAccount(accountObjectID);
      if (!account) return req.error(404, `Account ${accountObjectID} not found in C4C.`);

      const attachments = await c4c.listAttachments(accountObjectID, { includeBinary: true });
      if (!attachments.length) return req.error(400, 'No attachments found to migrate.');

      return this._runMigration(req, {
        accountID: account.AccountID,
        accountName: account.Name,
        targetEndpoint,
        attachments
      });
    });

    // Bound action on Attachments: migrate a single (multi-selected) attachment.
    this.on('migrate', 'Attachments', async (req) => {
      const accountObjectID = parentAccountID(req);
      const attachmentObjectID = req.params.at(-1)?.ID || req.params.at(-1);
      const { targetEndpoint } = req.data;
      if (!accountObjectID) {
        return req.reject(400, 'Migrate the attachment from within its account.');
      }

      const attachment = await c4c.getAttachment(accountObjectID, attachmentObjectID, { includeBinary: true });
      if (!attachment) return req.error(404, `Attachment ${attachmentObjectID} not found in C4C.`);

      const account = await c4c.getAccount(accountObjectID);
      const job = await this._runMigration(req, {
        accountID: account?.AccountID,
        accountName: account?.Name,
        targetEndpoint,
        attachments: [attachment]
      });
      const [item] = await cds.run(SELECT.from('cx.migration.MigrationItems').where({ job_ID: job.ID }));
      return item;
    });

    // Bound action on Accounts: delete ALL attachments of the account in C4C.
    this.on('deleteAllAttachments', 'Accounts', async (req) => {
      const accountObjectID = req.params.at(-1)?.ID || req.params.at(-1);
      const account = await c4c.getAccount(accountObjectID);
      if (!account) return req.error(404, `Account ${accountObjectID} not found in C4C.`);

      const res = await c4c.deleteAllAttachments(accountObjectID);
      if (res.total === 0) {
        req.info('No attachments to delete.');
        return 'No attachments to delete.';
      }
      if (res.failed) {
        const msg = `Deleted ${res.deleted} of ${res.total}; ${res.failed} failed.`;
        req.warn(`${msg} ${res.errors.slice(0, 3).join('; ')}`);
        return msg;
      }
      const msg = `Deleted all ${res.deleted} attachment(s) from C4C.`;
      req.info(msg);
      return msg;
    });

    // Bound action on Attachments: delete a single (multi-selected) attachment in C4C.
    this.on('deleteAttachment', 'Attachments', async (req) => {
      const attachmentObjectID = req.params.at(-1)?.ID || req.params.at(-1);
      try {
        await c4c.deleteAttachment(attachmentObjectID);
      } catch (e) {
        return req.error(502, `Delete failed: ${e.message}`);
      }
      req.info('Attachment deleted from C4C.');
      return true;
    });

    // Saved query: how many accounts currently match (ID list or filter).
    this.on('previewCount', 'SavedQueries', async (req) => {
      const q = await cds.run(SELECT.one.from(DB_QUERIES).where({ ID: req.params.at(-1).ID }));
      if (!q) return req.error(404, 'Saved query not found.');
      const ids = parseAccountIDs(q.filterAccountIDs);
      let count;
      if (ids.length) count = (await c4c.findAccountsByIDs(ids)).length;
      else if (q.filterSalesOrg) count = await c4c.countAccountsBySalesOrg(q.filterSalesOrg);
      else count = await c4c.countAccounts(buildAccountFilter(q));
      req.info(`${count} account(s) match this query.`);
      return count;
    });

    // Saved query: bulk-migrate attachments of every matching account.
    this.on('runMigration', 'SavedQueries', async (req) => {
      const q = await cds.run(SELECT.one.from(DB_QUERIES).where({ ID: req.params.at(-1).ID }));
      if (!q) return req.error(404, 'Saved query not found.');
      const { targetEndpoint } = req.data;

      const jobID = cds.utils.uuid();
      await cds.run(INSERT.into(DB_JOBS).entries({
        ID: jobID,
        jobName: `Bulk migrate: ${q.queryName}`,
        targetEndpoint,
        status: 'Running',
        startedAt: new Date().toISOString(),
        totalCount: 0, successCount: 0, failureCount: 0
      }));

      // Kick off the long-running migration in the background and return the
      // job immediately so the user can track progress in Migration Jobs.
      this._bulkMigrate(jobID, q, targetEndpoint)
        .catch(err => cds.log('migration').error('bulk migration failed', err));

      return cds.run(SELECT.one.from(DB_JOBS).where({ ID: jobID }));
    });

    return super.init();
  }

  /**
   * Background bulk migration: resolves every account targeted by the query
   * (explicit ID list, else paged filter), streams each attachment to the
   * target endpoint, and updates the job counters and per-file items as it
   * goes. Processed sequentially to bound memory.
   */
  async _bulkMigrate(jobID, query, targetEndpoint) {
    const counters = { total: 0, ok: 0, fail: 0 };

    const processAccounts = async (accounts) => {
      for (const acc of accounts) {
        let attachments = [];
        try {
          attachments = await c4c.listAttachments(acc.ObjectID, { includeBinary: true });
        } catch (e) {
          cds.log('migration').warn(`Account ${acc.AccountID}: cannot read attachments - ${e.message}`);
          continue;
        }
        for (const att of attachments) {
          counters.total++;
          const item = {
            ID: cds.utils.uuid(),
            job_ID: jobID,
            attachmentID: att.ObjectID,
            fileName: att.Name,
            mimeType: att.MimeType,
            fileSizeKB: Number(att.SizeInkB) || 0,
            status: 'Pending'
          };
          try {
            const { ref } = await target.send({
              targetEndpoint,
              fileName: att.Name,
              mimeType: att.MimeType,
              content: c4c.decodeBinary(att.Binary),
              metadata: {
                accountID: acc.AccountID?.trim(), accountName: acc.Name,
                sourceSystem: 'SAP-C4C', sourceID: att.ObjectID
              }
            });
            item.status = 'Migrated'; item.targetRef = ref; counters.ok++;
          } catch (e) {
            item.status = 'Failed'; item.message = e.message; counters.fail++;
          }
          await cds.run(INSERT.into(DB_ITEMS).entries(item));
        }
        await cds.run(UPDATE(DB_JOBS).set({
          totalCount: counters.total, successCount: counters.ok, failureCount: counters.fail
        }).where({ ID: jobID }));
      }
    };

    const list = await resolveAccountList(query);
    if (list) {
      await processAccounts(list);
    } else {
      const filter = buildAccountFilter(query);
      const pageSize = 50;
      for (let skip = 0; ; skip += pageSize) {
        const accounts = await c4c.listAccounts({ filter, skip, top: pageSize });
        if (!accounts.length) break;
        await processAccounts(accounts);
        if (accounts.length < pageSize) break;
      }
    }

    const { total, ok, fail } = counters;
    const status = (total === 0 || fail === 0) ? 'Completed' : (ok === 0 ? 'Failed' : 'PartiallyCompleted');
    await cds.run(UPDATE(DB_JOBS).set({
      status, finishedAt: new Date().toISOString(),
      totalCount: total, successCount: ok, failureCount: fail
    }).where({ ID: jobID }));
  }

  /**
   * Core migration routine: pushes each attachment's binary content (delivered
   * inline by C4C as base64) to the target endpoint and records the outcome in
   * a MigrationJob with one item per file.
   */
  async _runMigration(req, { accountID, accountName, targetEndpoint, attachments }) {
    const jobID = cds.utils.uuid();
    const startedAt = new Date().toISOString();

    const items = [];
    let successCount = 0;
    let failureCount = 0;

    for (const att of attachments) {
      const item = {
        ID: cds.utils.uuid(),
        job_ID: jobID,
        attachmentID: att.ObjectID,
        fileName: att.Name,
        mimeType: att.MimeType,
        fileSizeKB: Number(att.SizeInkB) || 0,
        status: 'Pending'
      };
      try {
        const content = c4c.decodeBinary(att.Binary);
        const { ref } = await target.send({
          targetEndpoint,
          fileName: att.Name,
          mimeType: att.MimeType,
          content,
          metadata: { accountID, accountName, sourceSystem: 'SAP-C4C', sourceID: att.ObjectID }
        });
        item.status = 'Migrated';
        item.targetRef = ref;
        successCount++;
      } catch (e) {
        item.status = 'Failed';
        item.message = e.message;
        failureCount++;
        req.warn?.(`Attachment ${att.Name} failed: ${e.message}`);
      }
      items.push(item);
    }

    const status =
      failureCount === 0 ? 'Completed' :
      successCount === 0 ? 'Failed' : 'PartiallyCompleted';

    const job = {
      ID: jobID,
      jobName: `Migrate ${attachments.length} attachment(s) of ${accountName || accountID}`,
      accountID, accountName, targetEndpoint,
      status, startedAt,
      finishedAt: new Date().toISOString(),
      totalCount: attachments.length,
      successCount, failureCount,
      items
    };

    await cds.run(INSERT.into(DB_JOBS).entries(job));
    return job;
  }
};
