'use strict';

/**
 * List the destinations visible to this app's bound destination service, with
 * their authentication type and URL — so we can identify the existing OBO /
 * principal-propagation destination to C4C and point the attachments panel at
 * it (set C4C_PP_DESTINATION or update srv/lib/c4c-user-client.js).
 *
 * Read-only. Run with the cloud bindings resolved:
 *   cds bind --exec --profile hybrid -- node scripts/list-destinations.js
 */

function destCreds() {
  const vcap = JSON.parse(process.env.VCAP_SERVICES || '{}');
  const svc = (vcap.destination || vcap.Destination || [])[0];
  if (!svc?.credentials) {
    throw new Error('No "destination" service found in VCAP_SERVICES — run via `cds bind --exec --profile hybrid`.');
  }
  return svc.credentials;
}

async function token(c) {
  const url = `${c.url.replace(/\/$/, '')}/oauth/token`;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: c.clientid, client_secret: c.clientsecret });
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`token ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

async function list(c, tok, scope) {
  const url = `${c.uri.replace(/\/$/, '')}/destination-configuration/v1/${scope}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${tok}` } });
  if (!res.ok) throw new Error(`${scope} ${res.status}: ${await res.text()}`);
  return res.json();
}

(async () => {
  let c;
  try { c = destCreds(); } catch (e) { console.error(e.message); process.exit(1); }
  let tok;
  try { tok = await token(c); } catch (e) { console.error(`Auth to destination service failed: ${e.message}`); process.exit(1); }

  const scopes = ['subaccountDestinations', 'instanceDestinations'];
  const all = [];
  for (const scope of scopes) {
    try {
      const rows = await list(c, tok, scope);
      for (const d of rows) all.push({ scope: scope.replace('Destinations', ''), ...d });
    } catch (e) { console.error(`List ${scope}: ${e.message}`); }
  }

  if (!all.length) { console.log('No destinations returned.'); return; }

  const authOf = (d) => d.Authentication || d.authentication || '(none)';
  const urlOf = (d) => d.URL || d.url || '';

  console.log('──────────────────────────────────────────────');
  console.log('All destinations (scope | auth | name → url):\n');
  for (const d of all.sort((a, b) => (a.Name || '').localeCompare(b.Name || ''))) {
    console.log(`  [${d.scope}] ${String(authOf(d)).padEnd(26)} ${d.Name}  →  ${urlOf(d)}`);
  }

  console.log('\n──────────────────────────────────────────────');
  console.log('Likely OBO / principal-propagation destinations to C4C:\n');
  const obo = all.filter(d => /SAMLBearer|JWTBearer|OAuth2UserTokenExchange|PrincipalPropagation/i.test(authOf(d)));
  const c4c = all.filter(d => /crm\.ondemand\.com|my332854/i.test(urlOf(d)));
  const show = [...new Set([...obo, ...c4c])];
  if (!show.length) console.log('  (none matched — check the full list above)');
  for (const d of show) {
    console.log(`  • ${d.Name}   auth=${authOf(d)}   url=${urlOf(d)}`);
    // Show any extra OAuth/SAML props that tell us how it is wired.
    for (const k of Object.keys(d)) {
      if (/audience|tokenServiceURL|clientKey|nameIdFormat|scope|authnContextClassRef/i.test(k)) {
        console.log(`       ${k} = ${d[k]}`);
      }
    }
  }
  console.log('\nTell me the destination name that points at C4C with an OBO auth type —');
  console.log('I will point the panel at it (C4C_PP_DESTINATION).');
})();
