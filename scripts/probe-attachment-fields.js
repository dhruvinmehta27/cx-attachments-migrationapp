'use strict';

/**
 * Dump the full field set of a few EXISTING (C4C-UI-created) account attachments,
 * so we can see the TypeCode / CategoryCode / etc. that a "normal" attachment
 * carries — and set the same on upload so OData-created attachments show up in
 * C4C's native Attachments tab.
 *
 *   cds bind --exec --profile hybrid -- node scripts/probe-attachment-fields.js [accountObjectID]
 *
 * Pass the ObjectID of an account that HAS attachments visible in C4C's UI.
 * Defaults to an account we know has some.
 */

const cds = require('@sap/cds');
let account = process.argv[2] || '00163E092ED91EE79CE265FAB1308E20';

(async () => {
  const c = await cds.connect.to('C4C_ODATA');
  // Accept a short Account ID (e.g. 32539) and resolve it to the ObjectID.
  if (!/^[0-9A-Fa-f]{32}$/.test(account)) {
    const r = await c.send({ method: 'GET', path: `/CorporateAccountCollection?$select=ObjectID,AccountID,Name&$filter=AccountID eq '${account}'&$top=1` });
    const rows = Array.isArray(r) ? r : (r?.value || r?.d?.results || (r?.d ? [r.d] : []));
    if (!rows.length) { console.log(`No account with AccountID ${account}`); return; }
    console.log(`AccountID ${account} -> ObjectID ${rows[0].ObjectID} (${rows[0].Name})\n`);
    account = rows[0].ObjectID;
  }
  const path =
    `/CorporateAccountCollection('${encodeURIComponent(account)}')` +
    `/CorporateAccountAttachmentFolder?$top=6&$orderby=CreatedOn desc`;
  const res = await c.send({ method: 'GET', path });
  const rows = Array.isArray(res) ? res : (res?.value || res?.d?.results || (res?.d ? [res.d] : []));
  if (!rows.length) {
    console.log(`No attachments on account ${account}. Pass an account ObjectID that has attachments in C4C.`);
    return;
  }
  console.log(`First ${rows.length} attachment(s) on account ${account} — all fields except Binary:\n`);
  for (const r of rows) {
    const o = {};
    for (const k of Object.keys(r)) {
      if (k === 'Binary' || k.startsWith('__')) continue;
      o[k] = r[k];
    }
    console.log(JSON.stringify(o, null, 2));
    console.log('---');
  }
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
