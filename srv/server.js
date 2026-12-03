const cds = require('@sap/cds');
const path = require('path');
const express = require('express');
const archiver = require('archiver');
const c4c = require('./lib/c4c-client');
const userC4C = require('./lib/c4c-user-client');
const { resolveQueryAccounts, resolveAccountsBatch } = require('./lib/query-accounts');

const BATCH_SIZE = 500;

const isNotFound = (e) => {
  const s = e?.code || e?.statusCode || e?.status || e?.response?.status;
  return String(s) === '404' || /not\s*found/i.test(e?.message || '');
};

/** Make a string safe to use as a file/folder name inside a zip. */
function safeName(s, fallback) {
  return String(s ?? fallback).trim().replace(/[\/\\:*?"<>|]/g, '_') || fallback;
}

/**
 * Stream a zip of the given accounts' attachments to the response.
 * Layout: <AccountID>/<fileName> — one folder per account.
 */
async function streamAccountsZip(res, accounts, archiveName) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName(archiveName, 'attachments')}.zip"`);

  // level 0: the payloads (pdf/msg/docx) are already compressed.
  const archive = archiver('zip', { zlib: { level: 0 } });
  archive.on('warning', err => cds.log('download').warn(err));
  archive.on('error', err => { cds.log('download').error(err); res.destroy(err); });
  archive.pipe(res);

  for (const acc of accounts) {
    const folder = safeName(acc.AccountID?.trim() || acc.ObjectID, acc.ObjectID);
    let attachments = [];
    try {
      attachments = await c4c.listAttachments(acc.ObjectID, { includeBinary: true });
    } catch (e) {
      cds.log('download').warn(`Account ${folder}: ${e.message}`);
      continue;
    }
    const used = new Set();
    for (const att of attachments) {
      let name = safeName(att.Name, att.ObjectID);
      // De-duplicate file names within the same account folder.
      if (used.has(name)) {
        const dot = name.lastIndexOf('.');
        const base = dot > 0 ? name.slice(0, dot) : name;
        const ext = dot > 0 ? name.slice(dot) : '';
        let i = 2;
        while (used.has(`${base} (${i})${ext}`)) i++;
        name = `${base} (${i})${ext}`;
      }
      used.add(name);
      archive.append(c4c.decodeBinary(att.Binary), { name: `${folder}/${name}` });
    }
  }
  await archive.finalize();
}

/**
 * Stream a zip of the given RFQs' attachments to the response.
 * Layout: <RFQ ID>/<fileName> — one folder per RFQ.
 */
async function streamRFQsZip(res, rfqs, archiveName) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName(archiveName, 'rfq-attachments')}.zip"`);

  const archive = archiver('zip', { zlib: { level: 0 } });
  archive.on('warning', err => cds.log('download').warn(err));
  archive.on('error', err => { cds.log('download').error(err); res.destroy(err); });
  archive.pipe(res);

  for (const rfq of rfqs) {
    const folder = safeName(rfq.ID?.trim() || rfq.ObjectID, rfq.ObjectID);
    let attachments = [];
    try {
      attachments = await c4c.listRFQAttachments(rfq.ObjectID, { includeBinary: true });
    } catch (e) {
      cds.log('download').warn(`RFQ ${folder}: ${e.message}`);
      continue;
    }
    const used = new Set();
    for (const att of attachments) {
      let name = safeName(att.Name, att.ObjectID);
      if (used.has(name)) {
        const dot = name.lastIndexOf('.');
        const base = dot > 0 ? name.slice(0, dot) : name;
        const ext = dot > 0 ? name.slice(dot) : '';
        let i = 2;
        while (used.has(`${base} (${i})${ext}`)) i++;
        name = `${base} (${i})${ext}`;
      }
      used.add(name);
      archive.append(c4c.decodeBinary(att.Binary), { name: `${folder}/${name}` });
    }
  }
  await archive.finalize();
}

/** The logged-in user's Azure AD token for OBO. The MSAL panel sends it as the
 *  X-user-token header (passed through by the approuter); fall back to a Bearer
 *  Authorization header. */
function getJwt(req) {
  const x = req.headers['x-user-token'] || req.headers['X-user-token'];
  if (x) return String(x);
  const h = req.headers.authorization || req.headers.Authorization || '';
  const m = String(h).match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : null;
}

/** A C4C ObjectID is hex; keep ids tight and safe for use in a URL path. */
const VALID_OBJECTID = /^[0-9A-Za-z]{1,70}$/;

/** Map a mapped attachment row to the fields the panel UI shows. */
function toPanelRow(r, type, parentId) {
  return {
    id: r.ObjectID,
    fileName: r.Name,
    mimeType: r.MimeType,
    fileSizeKB: r.SizeInkB,
    documentType: r.TypeCodeText,
    createdAt: r.CreatedOn,
    createdBy: r.CreatedBy,
    downloadUrl: `/migration/panel/${type}/${parentId}/download/${r.ObjectID}`,
  };
}

/** Stream a zip of one record's attachments (as the given user). */
async function streamRecordZip(res, jwt, type, parentId, archiveName, onlyIds) {
  let rows = await userC4C.listAttachments(jwt, type, parentId, { includeBinary: true });
  if (onlyIds && onlyIds.length) {
    const set = new Set(onlyIds.map(String));
    rows = rows.filter(r => set.has(String(r.ObjectID)));
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName(archiveName, 'attachments')}.zip"`);
  const archive = archiver('zip', { zlib: { level: 0 } });
  archive.on('warning', err => cds.log('panel').warn(err));
  archive.on('error', err => { cds.log('panel').error(err); res.destroy(err); });
  archive.pipe(res);
  const used = new Set();
  for (const att of rows) {
    let name = safeName(att.Name, att.ObjectID);
    if (used.has(name)) {
      const dot = name.lastIndexOf('.');
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let i = 2;
      while (used.has(`${base} (${i})${ext}`)) i++;
      name = `${base} (${i})${ext}`;
    }
    used.add(name);
    archive.append(userC4C.decodeBinary(att.Binary), { name });
  }
  await archive.finalize();
}

cds.on('bootstrap', (app) => {
  // Download one account's attachments, foldered by Account ID.
  app.get('/migration/download/account/:objectID', async (req, res) => {
    try {
      const account = await c4c.getAccount(req.params.objectID);
      if (!account) return res.status(404).send('Account not found in C4C.');
      await streamAccountsZip(res, [account], account.AccountID?.trim() || 'account');
    } catch (e) {
      cds.log('download').error(e);
      if (!res.headersSent) res.status(502).send(`Download failed: ${e.message}`);
    }
  });

  // Download a hand-picked set of accounts (multi-select), foldered by Account ID.
  // ?ids=<ObjectID>,<ObjectID>,...  (also accepts repeated ?id= params)
  app.get('/migration/download/accounts', async (req, res) => {
    try {
      const raw = [].concat(req.query.ids || [], req.query.id || []).join(',');
      const objectIDs = raw.split(',').map(s => s.trim()).filter(Boolean);
      if (!objectIDs.length) return res.status(400).send('No accounts selected.');
      const accounts = await c4c.findAccountsByObjectIDs(objectIDs);
      if (!accounts.length) return res.status(404).send('Selected accounts not found in C4C.');
      const name = accounts.length === 1
        ? (accounts[0].AccountID?.trim() || 'account')
        : `selected_${accounts.length}_accounts`;
      await streamAccountsZip(res, accounts, name);
    } catch (e) {
      cds.log('download').error(e);
      if (!res.headersSent) res.status(502).send(`Download failed: ${e.message}`);
    }
  });

  // Download all attachments for a saved query, one folder per account.
  app.get('/migration/download/query/:id', async (req, res) => {
    try {
      const q = await cds.run(SELECT.one.from('cx.migration.SavedQueries').where({ ID: req.params.id }));
      if (!q) return res.status(404).send('Saved query not found.');
      const accounts = await resolveQueryAccounts(q);
      if (!accounts.length) return res.status(404).send('No accounts match this query.');
      await streamAccountsZip(res, accounts, q.queryName || 'query');
    } catch (e) {
      cds.log('download').error(e);
      if (!res.headersSent) res.status(502).send(`Download failed: ${e.message}`);
    }
  });

  // Download one batch of a saved query (default 500 accounts), foldered by Account ID.
  app.get('/migration/download/query/:id/batch/:batchNo', async (req, res) => {
    try {
      const q = await cds.run(SELECT.one.from('cx.migration.SavedQueries').where({ ID: req.params.id }));
      if (!q) return res.status(404).send('Saved query not found.');
      const size = Math.max(1, Number(req.query.size) || BATCH_SIZE);
      const batchNo = Math.max(0, Number(req.params.batchNo) || 0);
      const accounts = await resolveAccountsBatch(q, { skip: batchNo * size, top: size });
      if (!accounts.length) return res.status(404).send('No accounts in this batch.');
      await streamAccountsZip(res, accounts, `${q.queryName || 'query'}_batch_${batchNo + 1}`);
    } catch (e) {
      cds.log('download').error(e);
      if (!res.headersSent) res.status(502).send(`Download failed: ${e.message}`);
    }
  });

  // Download one RFQ's attachments, foldered by RFQ ID.
  app.get('/migration/download/rfq/:objectID', async (req, res) => {
    try {
      const rfq = await c4c.getRFQ(req.params.objectID);
      if (!rfq) return res.status(404).send('RFQ not found in C4C.');
      await streamRFQsZip(res, [rfq], rfq.ID?.trim() || 'rfq');
    } catch (e) {
      cds.log('download').error(e);
      if (!res.headersSent) res.status(502).send(`Download failed: ${e.message}`);
    }
  });

  // Download a hand-picked set of RFQs (multi-select), foldered by RFQ ID.
  // ?ids=<ObjectID>,<ObjectID>,...
  app.get('/migration/download/rfqs', async (req, res) => {
    try {
      const raw = [].concat(req.query.ids || [], req.query.id || []).join(',');
      const objectIDs = raw.split(',').map(s => s.trim()).filter(Boolean);
      if (!objectIDs.length) return res.status(400).send('No RFQs selected.');
      const rfqs = await c4c.findRFQsByObjectIDs(objectIDs);
      if (!rfqs.length) return res.status(404).send('Selected RFQs not found in C4C.');
      const name = rfqs.length === 1
        ? (rfqs[0].ID?.trim() || 'rfq')
        : `selected_${rfqs.length}_rfqs`;
      await streamRFQsZip(res, rfqs, name);
    } catch (e) {
      cds.log('download').error(e);
      if (!res.headersSent) res.status(502).send(`Download failed: ${e.message}`);
    }
  });

  // ---- Embedded C4C attachments panel (per-user) -----------------------
  // Backs app/panel: list / download / upload a single record's attachments,
  // calling C4C AS the logged-in user (principal propagation). The record type
  // and ObjectID come from the C4C mashup URL (?type=&id=).
  //
  // Auth: these run as the user, so a forwarded user JWT is required. When the
  // app is deployed with the approuter in xsuaa mode the token is present; a
  // missing token yields 401 rather than silently using a technical user.

  const panelProd = (cds.env.profiles || []).includes('production') || process.env.NODE_ENV === 'production';

  // Local standalone: serve the panel UI from the CAP server too, so it can be
  // opened at /panel/index.html under `cds watch`. In production the approuter
  // serves /panel from its bundled resources (this never runs there).
  if (!panelProd) {
    app.use('/panel', express.static(path.join(__dirname, '..', 'app', 'panel', 'webapp')));
    cds.log('panel').info('Standalone panel served at /panel/index.html (dev/hybrid)');
  }

  // Cache business-id -> ObjectID (object IDs are stable).
  const objectIdCache = new Map();
  const OBJECTID_RE = /^[0-9A-Fa-f]{20,40}$/;

  const panelAuth = async (req, res) => {
    const type = String(req.params.type || '').toLowerCase();
    const rawId = String(req.params.id || '');
    if (!userC4C.TYPES[type]) { res.status(400).json({ error: `Unknown type "${type}"` }); return null; }
    if (!rawId) { res.status(400).json({ error: 'Missing record id' }); return null; }
    const jwt = getJwt(req);
    // OBO always needs the user's Azure AD token (X-user-token). No technical
    // fallback here — that's what the Fiori apps' routes are for.
    if (!jwt) { res.status(401).json({ error: 'Not authenticated — sign in first.' }); return null; }

    // C4C mashup ports expose the business id (e.g. Account number), not the
    // ObjectID the attachments API needs. If what we got is not an ObjectID,
    // resolve it (and cache the result).
    let id = rawId;
    if (!OBJECTID_RE.test(rawId)) {
      const key = type + ':' + rawId;
      id = objectIdCache.get(key);
      if (!id) {
        try { id = await userC4C.resolveObjectId(jwt, type, rawId); }
        catch (e) { panelError(res, e, 'Resolve id'); return null; }
        if (!id) { res.status(404).json({ error: `No ${type} found for ID "${rawId}"` }); return null; }
        objectIdCache.set(key, id);
      }
    }
    return { type, id, rawId, jwt };
  };

  const panelError = (res, e, action) => {
    const status = e?.statusCode || e?.response?.status || e?.status || 502;
    // Dig the real C4C reason out of the OData v2 error body, if present.
    const body = e?.response?.data;
    const c4cMsg =
      body?.error?.message?.value ||
      (typeof body?.error?.message === 'string' ? body.error.message : '') ||
      (typeof body === 'string' ? body.slice(0, 400) : '');
    const detail = c4cMsg || e.message;
    cds.log('panel').warn(`${action}: ${status} ${detail}`);
    // Dump the raw C4C body so no error shape is missed while we stabilise upload.
    if (body !== undefined) {
      try { cds.log('panel').warn(`${action} raw body: ${typeof body === 'string' ? body.slice(0, 800) : JSON.stringify(body).slice(0, 800)}`); }
      catch { /* ignore */ }
    }
    if (!res.headersSent) res.status(Number(status) >= 400 && Number(status) < 600 ? Number(status) : 502)
      .json({ error: `${action} failed: ${detail}` });
  };

  // List a record's attachments (metadata only).
  app.get('/migration/panel/:type/:id/attachments', async (req, res) => {
    const ctx = await panelAuth(req, res); if (!ctx) return;
    try {
      const rows = await userC4C.listAttachments(ctx.jwt, ctx.type, ctx.id);
      res.json({ type: ctx.type, id: ctx.id, count: rows.length, attachments: rows.map(r => toPanelRow(r, ctx.type, ctx.id)) });
    } catch (e) { panelError(res, e, 'List attachments'); }
  });

  // Download one attachment.
  app.get('/migration/panel/:type/:id/download/:attId', async (req, res) => {
    const ctx = await panelAuth(req, res); if (!ctx) return;
    const attId = String(req.params.attId || '');
    if (!VALID_OBJECTID.test(attId)) return res.status(400).send('Invalid attachment id');
    try {
      const att = await userC4C.getAttachment(ctx.jwt, ctx.type, ctx.id, attId, { includeBinary: true });
      if (!att) return res.status(404).send('Attachment not found.');
      const buf = userC4C.decodeBinary(att.Binary);
      res.setHeader('Content-Type', att.MimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName(att.Name, att.ObjectID)}"`);
      res.end(buf);
    } catch (e) { panelError(res, e, 'Download'); }
  });

  // Download all of a record's attachments as a zip.
  app.get('/migration/panel/:type/:id/download-all', async (req, res) => {
    const ctx = await panelAuth(req, res); if (!ctx) return;
    try {
      await streamRecordZip(res, ctx.jwt, ctx.type, ctx.id, `${ctx.type}_${ctx.id}`);
    } catch (e) { panelError(res, e, 'Download all'); }
  });

  // Upload a new attachment. Body is the raw file bytes; file name comes from
  // the X-File-Name header, mime type from Content-Type.
  app.post('/migration/panel/:type/:id/upload',
    express.raw({ type: () => true, limit: '60mb' }),
    async (req, res) => {
      const ctx = await panelAuth(req, res); if (!ctx) return;
      const name = decodeURIComponent(String(req.headers['x-file-name'] || '')).trim();
      if (!name) return res.status(400).json({ error: 'Missing X-File-Name header' });
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (!buffer.length) return res.status(400).json({ error: 'Empty file' });
      const mimeType = String(req.headers['content-type'] || '').split(';')[0] || undefined;
      const typeCode = String(req.headers['x-type-code'] || '').trim();
      try {
        const created = await userC4C.uploadAttachment(ctx.jwt, ctx.type, ctx.id, { name, mimeType, buffer, typeCode });
        res.json({ status: 'uploaded', id: created?.ObjectID, name });
      } catch (e) { panelError(res, e, 'Upload'); }
    });

  // Download a chosen subset of a record's attachments as a zip (per-user / OBO).
  app.post('/migration/panel/:type/:id/download-selected', express.json(), async (req, res) => {
    const ctx = await panelAuth(req, res); if (!ctx) return;
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String) : [];
    if (!ids.length) return res.status(400).json({ error: 'No attachments selected' });
    try {
      await streamRecordZip(res, ctx.jwt, ctx.type, ctx.id, `${ctx.type}_${ctx.id}_selected`, ids);
    } catch (e) { panelError(res, e, 'Download selected'); }
  });

  // Delete one attachment (per-user / OBO).
  app.post('/migration/panel/:type/:id/delete/:attId', express.json(), async (req, res) => {
    const ctx = await panelAuth(req, res); if (!ctx) return;
    const attId = String(req.params.attId || '');
    if (!VALID_OBJECTID.test(attId)) return res.status(400).json({ error: 'Invalid attachment id' });
    try {
      await userC4C.deleteAttachment(ctx.jwt, ctx.type, ctx.id, attId);
      res.json({ status: 'deleted', id: attId });
    } catch (e) { panelError(res, e, 'Delete'); }
  });

  // ---- Upload for the Fiori apps (technical user) ----------------------
  // Backs the "Upload" action on the Accounts Object Page attachments table.
  // Unlike the OBO panel above, this runs as the technical user (same mode as
  // the app's existing Delete/Download), so it works in the public app. Body is
  // the raw file bytes; file name from the X-File-Name header.
  app.post('/migration/upload/:type/:id',
    express.raw({ type: () => true, limit: '60mb' }),
    async (req, res) => {
      const type = String(req.params.type || '').toLowerCase();
      const id = String(req.params.id || '');
      if (!userC4C.TYPES[type]) return res.status(400).json({ error: `Unknown type "${type}"` });
      if (!VALID_OBJECTID.test(id)) return res.status(400).json({ error: 'Invalid record id' });
      const name = decodeURIComponent(String(req.headers['x-file-name'] || '')).trim();
      if (!name) return res.status(400).json({ error: 'Missing X-File-Name header' });
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (!buffer.length) return res.status(400).json({ error: 'Empty file' });
      const typeCode = String(req.headers['x-type-code'] || '').trim();
      try {
        // Technical user, via the same CAP remote service the app's reads/deletes
        // use (basic-auth + CSRF handled there) — reliable locally and on CF.
        const created = await c4c.uploadAttachment(type, id, { name, buffer, typeCode });
        res.json({ status: 'uploaded', id: created?.ObjectID, name });
      } catch (e) { panelError(res, e, 'Upload'); }
    });

  // ---- Bulk-delete tool (local/admin only) -----------------------------
  // A self-contained page (paste/upload a list, delete with live per-row
  // status) served at /delete-tool, backed by a single-attachment delete
  // endpoint the page calls once per attachment. The browser drives the loop,
  // so there is no long-running request to time out.
  //
  // These are raw Express routes (not behind CAP/xsuaa auth), so a destructive
  // delete endpoint must NOT be exposed on the deployed public URL. Enabled only
  // outside the production profile, unless ENABLE_DELETE_TOOL=true is set.
  const isProd = (cds.env.profiles || []).includes('production') || process.env.NODE_ENV === 'production';
  const deleteToolEnabled = process.env.ENABLE_DELETE_TOOL === 'true' || !isProd;

  if (deleteToolEnabled) {
    app.use('/delete-tool', express.static(path.join(__dirname, '..', 'app', 'delete-tool')));

    app.post('/migration/delete/attachment', express.json(), async (req, res) => {
      const id = String(req.body?.id || '').trim().toUpperCase();
      if (!/^[0-9A-F]{32}$/.test(id)) {
        return res.status(400).json({ status: 'error', message: 'Invalid attachment ObjectID' });
      }
      try {
        await c4c.deleteAttachment(id);
        res.json({ status: 'deleted' });
      } catch (e) {
        if (isNotFound(e)) return res.json({ status: 'gone' });
        cds.log('delete').warn(`${id}: ${e.message}`);
        res.status(502).json({ status: 'error', message: e.message });
      }
    });
    cds.log('delete').info('Bulk-delete tool enabled at /delete-tool');
  }
});

module.exports = cds.server;
