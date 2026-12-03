const cds = require('@sap/cds');

/**
 * Thin wrapper around the remote SAP C4C OData service (`C4C_ODATA`).
 * All access goes through the destination configured under
 * `cds.requires.C4C_ODATA` in package.json.
 *
 * Note: the C4C attachment collection cannot be queried at the service root
 * ("not supported by the processor"). Attachments are therefore always read
 * by navigating from their parent account:
 *   /CorporateAccountCollection('<id>')/CorporateAccountAttachmentFolder
 */
class C4CClient {
  async connect() {
    if (!this._srv) this._srv = await cds.connect.to('C4C_ODATA');
    return this._srv;
  }

  /** Read a single account by its C4C ObjectID. */
  async getAccount(objectID) {
    const c4c = await this.connect();
    const { CorporateAccountCollection } = c4c.entities;
    return c4c.run(SELECT.one.from(CorporateAccountCollection).where({ ObjectID: objectID }));
  }

  /**
   * List accounts matching a filter, one page at a time.
   * @param {object} [opts]
   * @param {object} [opts.filter]  CQN-style equality filter (e.g. { CountryCode: 'DE' })
   * @param {number} [opts.skip]
   * @param {number} [opts.top]
   * @param {string[]} [opts.columns]
   */
  async listAccounts({ filter, skip = 0, top = 100, columns } = {}) {
    const c4c = await this.connect();
    const { CorporateAccountCollection } = c4c.entities;
    let q = SELECT.from(CorporateAccountCollection).columns(
      ...(columns || ['ObjectID', 'AccountID', 'Name', 'RoleCodeText', 'LifeCycleStatusCode', 'City', 'CountryCode'])
    );
    if (filter && Object.keys(filter).length) q = q.where(filter);
    q = q.limit(top, skip);
    return c4c.run(q);
  }

  /**
   * Resolve accounts for an explicit list of AccountIDs. Queries in chunks
   * (OR-ed equality) so a long pasted list never produces an over-long URL.
   */
  async findAccountsByIDs(ids, { chunkSize = 10 } = {}) {
    if (!ids?.length) return [];
    const c4c = await this.connect();
    const { CorporateAccountCollection } = c4c.entities;
    const cols = ['ObjectID', 'AccountID', 'Name', 'RoleCodeText', 'LifeCycleStatusCode', 'City', 'CountryCode'];
    const out = new Map();
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const xpr = [];
      chunk.forEach((id, j) => {
        if (j) xpr.push('or');
        xpr.push({ ref: ['AccountID'] }, '=', { val: id });
      });
      const rows = await c4c.run(SELECT.from(CorporateAccountCollection).columns(...cols).where(xpr));
      for (const r of rows) out.set(r.ObjectID, r);
    }
    return [...out.values()];
  }

  /**
   * One page of the sales-data collection for a sales org. Uses $inlinecount so
   * a single round-trip yields both the page and the total count.
   */
  async _salesDataPage(salesOrg, { skip = 0, top = 50, count = false } = {}) {
    const c4c = await this.connect();
    const org = String(salesOrg).replace(/^=+/, '').trim().replace(/'/g, "''");
    const filter = encodeURIComponent(`SalesOrganisationID eq '${org}'`);
    let path = `/CorporateAccountSalesDataCollection?$filter=${filter}` +
      `&$select=ParentObjectID,AccountID&$top=${top}&$skip=${skip}`;
    if (count) path += '&$inlinecount=allpages';
    const res = await c4c.send({ method: 'GET', path });
    const rows = this._rows(res);
    let total;
    if (count) {
      const raw = res?.d?.__count ?? res?.__count ?? res?.['@odata.count'] ?? res?.['odata.count'];
      total = raw != null ? Number(raw) : undefined;
    }
    return { rows, total };
  }

  /** One page of account ObjectIDs for a sales org (+ total count when asked). */
  async salesOrgAccountPage(salesOrg, { skip = 0, top = 50, withCount = true } = {}) {
    const { rows, total } = await this._salesDataPage(salesOrg, { skip, top, count: withCount });
    let count = total;
    if (withCount && !Number.isFinite(count)) count = await this.countAccountsBySalesOrg(salesOrg);
    return { parentIDs: rows.map(r => r.ParentObjectID).filter(Boolean), count };
  }

  /** Total accounts in a sales org: $inlinecount if available, else paged count. */
  async countAccountsBySalesOrg(salesOrg, { pageSize = 1000, max = 500000 } = {}) {
    const { total } = await this._salesDataPage(salesOrg, { skip: 0, top: 1, count: true });
    if (Number.isFinite(total)) return total;
    let n = 0;
    for (let skip = 0; ; skip += pageSize) {
      const { rows } = await this._salesDataPage(salesOrg, { skip, top: pageSize });
      n += rows.length;
      if (rows.length < pageSize || n >= max) break;
    }
    return n;
  }

  /**
   * Resolve ALL accounts belonging to a sales organization (for bulk migration).
   * Pages through the sales-data collection; ParentObjectID is the account.
   */
  async findAccountsBySalesOrg(salesOrg, { pageSize = 200, max = 100000 } = {}) {
    if (!salesOrg) return [];
    const out = new Map();
    for (let skip = 0; ; skip += pageSize) {
      const { rows } = await this._salesDataPage(salesOrg, { skip, top: pageSize });
      for (const r of rows) {
        if (r.ParentObjectID) out.set(r.ParentObjectID, { ObjectID: r.ParentObjectID, AccountID: r.AccountID });
      }
      if (rows.length < pageSize || out.size >= max) break;
    }
    return [...out.values()];
  }

  /** Fetch full account records for a list of ObjectIDs (chunked OR queries). */
  async findAccountsByObjectIDs(objectIDs, { chunkSize = 10 } = {}) {
    if (!objectIDs?.length) return [];
    const c4c = await this.connect();
    const { CorporateAccountCollection } = c4c.entities;
    const cols = ['ObjectID', 'AccountID', 'Name', 'RoleCodeText', 'LifeCycleStatusCode', 'City', 'CountryCode', 'EntityLastChangedOn'];
    const out = new Map();
    for (let i = 0; i < objectIDs.length; i += chunkSize) {
      const chunk = objectIDs.slice(i, i + chunkSize);
      const xpr = [];
      chunk.forEach((id, j) => {
        if (j) xpr.push('or');
        xpr.push({ ref: ['ObjectID'] }, '=', { val: id });
      });
      const rows = await c4c.run(SELECT.from(CorporateAccountCollection).columns(...cols).where(xpr));
      for (const r of rows) out.set(r.ObjectID, r);
    }
    return [...out.values()];
  }

  /** Count accounts matching a filter (pages through ObjectIDs only). */
  async countAccounts(filter, { max = 100000, pageSize = 1000 } = {}) {
    let skip = 0, total = 0;
    for (;;) {
      const rows = await this.listAccounts({ filter, skip, top: pageSize, columns: ['ObjectID'] });
      total += rows.length;
      if (rows.length < pageSize || total >= max) break;
      skip += pageSize;
    }
    return total;
  }

  /**
   * List ALL attachments of an account by navigating from the account. Pages
   * through the C4C collection ($top/$skip) so the full set is returned even
   * when it exceeds C4C's default page size — the service layer then does the
   * search / filter / sort / paging in memory.
   * @param {string} accountObjectID  C4C ObjectID of the parent account
   * @param {object} [opts]
   * @param {string[]} [opts.onlyIDs]      optional subset of attachment ObjectIDs
   * @param {boolean} [opts.includeBinary] include the base64 Binary payload
   * @returns {Promise<object[]>} raw C4C attachment rows
   */
  async listAttachments(accountObjectID, { onlyIDs, includeBinary } = {}) {
    const c4c = await this.connect();
    const fields = [
      'ObjectID', 'ParentObjectID', 'AccountID', 'Name', 'MimeType',
      'SizeInkB', 'DocumentLink', 'CategoryCode', 'TypeCodeText', 'CreatedOn', 'CreatedBy'
    ];
    if (includeBinary) fields.push('Binary');
    const base =
      `/CorporateAccountCollection('${encodeURIComponent(accountObjectID)}')` +
      `/CorporateAccountAttachmentFolder?$select=${fields.join(',')}`;
    const pageSize = 1000;
    let rows = [];
    for (let skip = 0; ; skip += pageSize) {
      const res = await c4c.send({ method: 'GET', path: `${base}&$top=${pageSize}&$skip=${skip}` });
      const page = this._rows(res);
      rows = rows.concat(page);
      if (page.length < pageSize) break;
    }
    if (onlyIDs?.length) rows = rows.filter(r => onlyIDs.includes(r.ObjectID));
    return rows;
  }

  /** Read the metadata + binary of one attachment (still via the parent account). */
  async getAttachment(accountObjectID, attachmentObjectID, { includeBinary } = {}) {
    const [row] = await this.listAttachments(accountObjectID, {
      onlyIDs: [attachmentObjectID], includeBinary
    });
    return row || null;
  }


  /**
   * Delete a single attachment in C4C. CSRF handling (fetch token + retry) is
   * done automatically by the odata-v2 client because `csrf: true` is set on
   * the C4C_ODATA destination.
   */
  async deleteAttachment(attachmentObjectID /* accountObjectID: unused for delete */) {
    const c4c = await this.connect();
    // C4C operations on attachments are ASYMMETRIC:
    //   - READ  : only by navigating from the parent account (see listAttachments);
    //             the attachment collection can't be queried at the service root.
    //   - DELETE: only by the attachment's own key, i.e.
    //             DELETE /CorporateAccountAttachmentFolderCollection('<id>')
    //             DELETE via the account navigation path is rejected with
    //             "ResourcePath with NavigationPath is not supported for this Request Type".
    // CSRF (fetch token + retry) is handled by the odata-v2 client because the
    // destination sets `csrf: true`.
    const { CorporateAccountAttachmentFolderCollection } = c4c.entities;
    await c4c.run(DELETE.from(CorporateAccountAttachmentFolderCollection).where({ ObjectID: attachmentObjectID }));
    return true;
  }

  /**
   * Delete every attachment of an account (post-migration cleanup).
   * Deletes sequentially and keeps going on individual failures.
   * @returns {Promise<{total:number, deleted:number, failed:number, errors:string[]}>}
   */
  async deleteAllAttachments(accountObjectID) {
    const rows = await this.listAttachments(accountObjectID);
    let deleted = 0;
    const errors = [];
    for (const r of rows) {
      try {
        await this.deleteAttachment(r.ObjectID, r.ParentObjectID || accountObjectID);
        deleted++;
      } catch (e) {
        errors.push(`${r.Name || r.ObjectID}: ${e.message}`);
      }
    }
    return { total: rows.length, deleted, failed: errors.length, errors };
  }

  /**
   * Create a new attachment on a record AS THE TECHNICAL USER, through the same
   * CAP remote service the reads/deletes use (so basic-auth + CSRF are handled
   * exactly as for the rest of the app). Used by the Fiori apps' Upload action.
   * (The per-user OBO upload path lives in c4c-user-client.js.)
   * @param {string} type      account | opportunity | quote | rfq
   * @param {string} parentId  the parent record's C4C ObjectID
   * @param {{name:string, buffer:Buffer}} file
   */
  async uploadAttachment(type, parentId, { name, buffer, typeCode } = {}) {
    const b64 = Buffer.isBuffer(buffer) ? buffer.toString('base64') : String(buffer || '');
    const t = String(type || '').toLowerCase();
    const entries = { ParentObjectID: parentId, Name: name, Binary: b64 };
    if (t === 'rfq') {
      const rfq = await this.connectRFQ();
      const { RFQAttachmentsCollection } = rfq.entities;
      return rfq.run(INSERT.into(RFQAttachmentsCollection).entries(entries));
    }
    const coll = {
      account: 'CorporateAccountAttachmentFolderCollection',
      opportunity: 'OpportunityAttachmentFolderCollection',
      quote: 'SalesQuoteAttachmentFolderCollection',
    }[t];
    if (!coll) throw Object.assign(new Error(`Unknown object type: ${type}`), { statusCode: 400 });
    // Document type so the attachment shows in C4C's native Attachments tab.
    // Use the type the user picked on upload; else the default
    // (10001 = Standard Attachment, overridable via C4C_ATTACHMENT_TYPECODE).
    entries.TypeCode = (typeCode && String(typeCode).trim())
      || process.env.C4C_ATTACHMENT_TYPECODE || '10001';
    const c4c = await this.connect();
    return c4c.run(INSERT.into(c4c.entities[coll]).entries(entries));
  }

  // ---- RFQs (custom C4C object: /sap/c4c/odata/cust/v1/zrfq) ----------

  async connectRFQ() {
    if (!this._rfq) this._rfq = await cds.connect.to('C4C_RFQ');
    return this._rfq;
  }

  /** Read a single RFQ by its C4C ObjectID. */
  async getRFQ(objectID) {
    const rfq = await this.connectRFQ();
    const { RFQRootCollection } = rfq.entities;
    return rfq.run(SELECT.one.from(RFQRootCollection).where({ ObjectID: objectID }));
  }

  /** Fetch RFQ header records for a list of ObjectIDs (chunked OR queries). */
  async findRFQsByObjectIDs(objectIDs, { chunkSize = 10 } = {}) {
    if (!objectIDs?.length) return [];
    const rfq = await this.connectRFQ();
    const { RFQRootCollection } = rfq.entities;
    const cols = ['ObjectID', 'ID', 'Name', 'Account', 'AccountName'];
    const out = new Map();
    for (let i = 0; i < objectIDs.length; i += chunkSize) {
      const chunk = objectIDs.slice(i, i + chunkSize);
      const xpr = [];
      chunk.forEach((id, j) => {
        if (j) xpr.push('or');
        xpr.push({ ref: ['ObjectID'] }, '=', { val: id });
      });
      const rows = await rfq.run(SELECT.from(RFQRootCollection).columns(...cols).where(xpr));
      for (const r of rows) out.set(r.ObjectID, r);
    }
    return [...out.values()];
  }

  /**
   * List ALL attachments of an RFQ by navigating from the RFQ. Pages through
   * the C4C collection ($top/$skip) so the full set is returned.
   * @param {string} rfqObjectID  C4C ObjectID of the parent RFQ
   * @param {object} [opts]
   * @param {string[]} [opts.onlyIDs]      optional subset of attachment ObjectIDs
   * @param {boolean} [opts.includeBinary] include the base64 Binary payload
   * @returns {Promise<object[]>} raw C4C attachment rows
   */
  async listRFQAttachments(rfqObjectID, { onlyIDs, includeBinary } = {}) {
    const rfq = await this.connectRFQ();
    const fields = [
      'ObjectID', 'ParentObjectID', 'RFQRootID', 'Name', 'MimeType',
      'SizeInkB', 'DocumentLink', 'CategoryCode', 'CategoryCodeText',
      'TypeCode', 'TypeCodeText', 'CreatedOn', 'CreatedBy', 'Title'
    ];
    if (includeBinary) fields.push('Binary');
    const base =
      `/RFQRootCollection('${encodeURIComponent(rfqObjectID)}')` +
      `/RFQAttachments?$select=${fields.join(',')}`;
    const pageSize = 1000;
    let rows = [];
    for (let skip = 0; ; skip += pageSize) {
      const res = await rfq.send({ method: 'GET', path: `${base}&$top=${pageSize}&$skip=${skip}` });
      const page = this._rows(res);
      rows = rows.concat(page);
      if (page.length < pageSize) break;
    }
    if (onlyIDs?.length) rows = rows.filter(r => onlyIDs.includes(r.ObjectID));
    return rows;
  }

  /**
   * Fetch RFQ headers for a list of human RFQ IDs. Splits into chunks small
   * enough for the custom C4C service to accept (it 500s on very large $filter
   * OR-lists) and runs them with bounded concurrency so even a few thousand IDs
   * resolve in a few seconds rather than timing out.
   */
  async listRFQsByIDs(ids, { chunkSize = 75, concurrency = 6 } = {}) {
    if (!ids?.length) return [];
    const rfq = await this.connectRFQ();
    const { RFQRootCollection } = rfq.entities;
    const cols = [
      'ObjectID', 'ID', 'Name', 'RFQStatusText', 'RFQTypeText',
      'Account', 'AccountName', 'SupplierID', 'SupplierName', 'OwnerName',
      'NoOfAttachments', 'CreationDateTime', 'LastChangeDateTime'
    ];
    const chunks = [];
    for (let i = 0; i < ids.length; i += chunkSize) chunks.push(ids.slice(i, i + chunkSize));

    const out = new Map();
    let next = 0;
    const worker = async () => {
      while (next < chunks.length) {
        const chunk = chunks[next++];
        const xpr = [];
        chunk.forEach((v, j) => {
          if (j) xpr.push('or');
          xpr.push({ ref: ['ID'] }, '=', { val: v });
        });
        const rows = await rfq.run(SELECT.from(RFQRootCollection).columns(...cols).where(xpr));
        for (const r of rows) out.set(r.ObjectID, r);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
    return [...out.values()];
  }

  /** Read the metadata + binary of one RFQ attachment (via the parent RFQ). */
  async getRFQAttachment(rfqObjectID, attachmentObjectID, { includeBinary } = {}) {
    const [row] = await this.listRFQAttachments(rfqObjectID, {
      onlyIDs: [attachmentObjectID], includeBinary
    });
    return row || null;
  }

  /** Decode a C4C base64 Binary value into a Buffer. */
  decodeBinary(binary) {
    if (binary == null) return Buffer.alloc(0);
    if (Buffer.isBuffer(binary)) return binary;
    return Buffer.from(String(binary), 'base64');
  }

  /** Normalise the various OData v2 response shapes into a plain array of rows. */
  _rows(res) {
    if (!res) return [];
    if (Array.isArray(res)) return res;
    if (Array.isArray(res.value)) return res.value;
    if (res.d?.results) return res.d.results;
    if (res.d) return [res.d];
    return [];
  }
}

module.exports = new C4CClient();
