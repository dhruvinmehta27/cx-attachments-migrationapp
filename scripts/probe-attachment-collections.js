'use strict';

/**
 * Probe the C4C c4codataapi $metadata to confirm the exact entity-set names and
 * capabilities (creatable/updatable/deletable) for the objects we attach to:
 * accounts, opportunities, sales quotes — plus every *Attachment* collection.
 *
 * Read-only. Run it with the app's cloud bindings resolved, same as the
 * bulk-delete script:
 *
 *   cds bind --exec --profile hybrid -- node scripts/probe-attachment-collections.js
 *
 * Use the output to confirm/correct the entity names in
 * srv/external/C4C_ODATA.cds before building upload on top of them.
 */

const DESTINATION = process.env.C4C_DESTINATION || 'C4C_PROD_HARDCODED';
const METADATA_PATH = '/sap/c4c/odata/v1/c4codataapi/$metadata';

async function fetchMetadata() {
  // Prefer the SAP Cloud SDK http-client (resolves the bound destination).
  const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
  const res = await executeHttpRequest(
    { destinationName: DESTINATION },
    { method: 'GET', url: METADATA_PATH }
  );
  return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
}

// Pull every <EntitySet .../> with its Name, EntityType and sap:* capabilities.
function parseEntitySets(xml) {
  const out = [];
  const re = /<EntitySet\b([^>]*)\/?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const attrs = m[1];
    const get = (k) => (attrs.match(new RegExp(`\\b${k}="([^"]*)"`)) || [])[1];
    out.push({
      name: get('Name'),
      type: get('EntityType'),
      creatable: get('sap:creatable') ?? '(default true)',
      updatable: get('sap:updatable') ?? '(default true)',
      deletable: get('sap:deletable') ?? '(default true)',
    });
  }
  return out;
}

(async () => {
  let xml;
  try {
    xml = await fetchMetadata();
  } catch (e) {
    console.error(`Failed to fetch $metadata via destination "${DESTINATION}": ${e.message}`);
    console.error('Make sure you ran this through: cds bind --exec --profile hybrid -- node scripts/probe-attachment-collections.js');
    process.exit(1);
  }

  const sets = parseEntitySets(xml);
  if (!sets.length) {
    console.error('No <EntitySet> elements found — did the metadata come back as HTML/error? First 300 chars:');
    console.error(String(xml).slice(0, 300));
    process.exit(1);
  }

  const want = /Attachment|Opportunity|SalesQuote|CorporateAccount/i;
  const relevant = sets.filter(s => want.test(s.name || ''));

  console.log('──────────────────────────────────────────────');
  console.log(`Entity sets in c4codataapi: ${sets.length} total. Relevant ones:\n`);
  console.log('  creatable  updatable  deletable   EntitySet');
  console.log('  ─────────  ─────────  ─────────   ─────────');
  for (const s of relevant.sort((a, b) => (a.name || '').localeCompare(b.name || ''))) {
    const c = String(s.creatable).padEnd(9);
    const u = String(s.updatable).padEnd(9);
    const d = String(s.deletable).padEnd(9);
    console.log(`  ${c}  ${u}  ${d}   ${s.name}`);
  }
  console.log('──────────────────────────────────────────────');

  // Specifically confirm the four objects we care about.
  const check = {
    'CorporateAccountCollection': 'Account',
    'CorporateAccountAttachmentFolderCollection': 'Account attachments',
    'OpportunityCollection': 'Opportunity',
    'OpportunityAttachmentFolderCollection': 'Opportunity attachments',
    'SalesQuoteCollection': 'Sales quote',
    'SalesQuoteAttachmentFolderCollection': 'Sales quote attachments',
  };
  console.log('Expected entity sets for this feature:');
  for (const [name, label] of Object.entries(check)) {
    const found = sets.find(s => s.name === name);
    if (found) console.log(`   ✓ ${name}  (${label})  creatable=${found.creatable}`);
    else console.log(`   ✗ ${name}  (${label})  — NOT FOUND, search the list above for the right name`);
  }
  console.log('\nAlso note the exact names of any *AttachmentFolder* sets above for RFQ/ticket/etc.');
})();
