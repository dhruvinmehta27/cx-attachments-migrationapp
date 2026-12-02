# Embedded Attachments tab in C4C (per Account / Opportunity / RFQ / Quote)

Goal: embed this app inside **classic SAP Cloud for Customer** as a tab on each
object screen, where a logged-in C4C user can **upload** and **download**
documents for *that* record. Every action runs **as the real C4C user**
(principal propagation), so uploads are attributed to them and access follows
their C4C authorizations.

Objects in scope and their C4C OData entity sets (confirm names with
`scripts/probe-attachment-collections.js`):

| Object      | Parent entity set            | Attachment entity set                          |
|-------------|------------------------------|------------------------------------------------|
| Account     | `CorporateAccountCollection` | `CorporateAccountAttachmentFolderCollection`   |
| Opportunity | `OpportunityCollection`      | `OpportunityAttachmentFolderCollection`        |
| Sales Quote | `SalesQuoteCollection`       | `SalesQuoteAttachmentFolderCollection`         |
| RFQ (custom)| `RFQRootCollection` (zrfq)   | `RFQAttachments` nav → `RFQAttachmentsCollection` |

---

## Architecture

```
C4C object screen (Account/Opportunity/RFQ/Quote)
   └─ URL Mashup (iframe)  ──loads──▶  approuter  /panel/index.html?type=…&id=<ObjectID>
                                           │  (requires IAS login; silent SSO if same IAS as C4C)
                                           ▼
                                    CAP srv  /migration/panel/*   (authenticated-user)
                                           │  principal propagation (user JWT → SAML bearer)
                                           ▼
                                    C4C c4codataapi  (acts AS the logged-in user)
```

Reads navigate from the parent (`…Collection('<id>')/<AttachmentNav>`); deletes
and uploads address the attachment entity by key / parent collection — the same
asymmetry the bulk tooling already handles.

---

## A. App changes (in this repo — done in code)

1. **External models** — `srv/external/C4C_ODATA.cds` now includes Opportunity
   and SalesQuote parent + attachment-folder entities (Account + RFQ already
   existed).
2. **Panel UI** — `app/panel/` : a single lightweight page that reads
   `?type=&id=` and lists that record's documents with Upload + Download.
3. **Backend** — `GET/POST /migration/panel/:type/:id/...` routes for list,
   download (one + zip), and upload, calling C4C with the **user's** token.
4. **Auth** — the app flips from public to **IAS/XSUAA** (see section D). The
   `PUBLIC_NO_AUTH` interim mode is removed.
5. **Framing** — the approuter is configured to allow being iframed by the C4C
   origin (`frame-ancestors https://my332854.crm.ondemand.com`).

## B. BTP configuration — ALREADY DONE (reuse existing OBO)

The dashboard app and MCP already use an OBO (On-Behalf-Of / principal
propagation) destination to C4C, so the IAS trust, the C4C OAuth client and the
destination all exist. We **reuse** it — nothing new to create.

Confirmed by `scripts/list-destinations.js`:

| Destination     | Auth                        | URL                                      | For |
|-----------------|-----------------------------|------------------------------------------|-----|
| **`C4C_PRD_OBO`** | OAuth2SAMLBearerAssertion | `https://my332854-sso.crm.ondemand.com`  | **Prod (this app uses this)** |
| `C4C_QUA_OBO`   | OAuth2SAMLBearerAssertion   | `https://my352500-sso.crm.ondemand.com`  | QA |
| `C4C_PROD_HARDCODED` | BasicAuthentication    | `https://my332854.crm.ondemand.com`      | technical user — bulk/background |

`C4C_PRD_OBO` details: `nameIdFormat=email`, `clientKey=_604871212AA`,
`audience=HTTPS://my332854-sso.crm.ondemand.com`, token service on the `-sso`
host. The app points at it via `C4C_PP_DESTINATION` (set in `mta.yaml`,
default `C4C_PRD_OBO`; set `C4C_QUA_OBO` for QA). The technical-user
`C4C_PROD_HARDCODED` stays for the bulk/background jobs.

## C. C4C configuration — ALREADY DONE (IdP + OAuth client exist)

The IAS-as-OAuth-IdP and the OAuth 2.0 client that `C4C_PRD_OBO` relies on are
already registered (that's why the dashboard/MCP OBO works). Nothing to create.
The only remaining C4C-side task is the mashups:

3. **Mashups (per object screen)** — Administrator → *Mashup Authoring* →
   New **URL Mashup**:
   - Port binding: pick the screen's outbound port that carries the record key
     (e.g. Account → the account port exposing `UUID`/`ObjectID`).
   - URL: `https://<approuter-host>/panel/index.html?type=account&id={ObjectID}`
     (use `type=opportunity|rfq|quote` and the matching port field per screen).
   - Then on the object's screen (via *Adapt → Edit Master Layout*) add the
     mashup as a tab/facet.
   - Repeat for Opportunity, RFQ (custom object UI), and Sales Quote.

> **iframe SSO caveat:** silent SSO inside the C4C iframe depends on browser
> third-party-cookie policy. If the login does not complete silently, the
> fallback is to open the panel in a new window from the mashup, or to use the
> C4C side-pane. We will confirm behaviour once the trust is in place.

## D. Auth flip in the app (done in code, deployed together with B/C)

- `cds.requires.auth` → `xsuaa` (production); approuter routes → `authenticationType: xsuaa`, `authenticationMethod: route`.
- `xs-security.json` scope/role already exists (`Migrate` / `C4C_Migration_User`); the panel requires `authenticated-user`.
- The panel's C4C calls use `C4C_PRD_OBO` + the inbound user JWT; everything else keeps `C4C_PROD_HARDCODED`.

---

## Test plan (after B + C are configured and the app is deployed)

1. Run `scripts/probe-attachment-collections.js` — confirm the four entity sets
   exist and are `creatable=true`.
2. Open the panel URL directly in a browser logged into IAS:
   `/panel/index.html?type=account&id=<a real account ObjectID>` → should list
   that account's documents.
3. Upload a small file → appears in the list → appears in C4C under that account,
   authored by **your** user (confirms principal propagation).
4. Download it back; checksum matches.
5. Repeat for opportunity / quote / rfq.
6. Add the mashup to one screen in C4C and confirm it loads in the tab.
