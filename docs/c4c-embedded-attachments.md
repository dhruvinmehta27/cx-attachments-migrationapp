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

> **OBO is Azure AD, not IAS/XSUAA.** The dashboard logs users in with **MSAL
> (Azure AD)** and sends that Azure token to its API, which forwards it to the
> Destination Service as `X-user-token`; the `C4C_PRD_OBO` destination validates
> it against Azure AD JWKS and exchanges it (SAML bearer) for a user-scoped C4C
> token. The panel now does exactly this (MSAL in `app/panel`, OBO in
> `srv/lib/c4c-user-client.js`) — it does **not** use the approuter/XSUAA login.
>
> **Admin step required:** add the panel's redirect URI as a **SPA** redirect in
> the Azure app registration `6e70fc21-4a12-4191-803f-1433e14e7ac0`:
> `https://<approuter-host>/panel/index.html`. Without it, MSAL login fails with
> a redirect-URI mismatch. (`access_as_user` scope + tenant
> `0f861177-7722-4f06-8db9-3384e5321a9f`, same as the dashboard.)

## B. BTP configuration — ALREADY DONE (reuse existing OBO)

The dashboard app and MCP already use an OBO (On-Behalf-Of) destination to C4C,
so the Azure AD trust, the C4C OAuth client and the destination all exist. We
**reuse** it — nothing new to create.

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

3. **Mashups (per object screen)** — see the detailed walkthrough below.

---

## Mashup walkthrough (classic C4C)

Do this once deployed, so the mashup points at the real approuter URL. Find the
host with `cf apps` (the `...-approuter` route), e.g.
`https://<org>-<space>-...-approuter.cfapps.eu10.hana.ondemand.com`.

### Account (the template — repeat for the others)

1. **Administrator → Mashup Authoring → New → URL Mashup.**
2. **Mashup Category**: any sensible category (e.g. *Company / Business & Social*).
3. **Port Binding**: pick the port that carries the account key. On the Account
   screen this is the **Account / Customer** port; it exposes the account's
   **`UUID`** (= the C4C ObjectID our panel needs). (Use the port preview to see
   the exact field name — it's the 32-hex UUID, not the display AccountID.)
4. **URL**: `https://<approuter-host>/panel/index.html`  ·  **Method**: GET.
5. **Parameters added to URL** (two):
   - `type` → **Constant** `account`
   - `id`   → **Mapped** to the port's `UUID` field
   The effective URL becomes `…/panel/index.html?type=account&id=<UUID>`.
6. **Preview** with a sample UUID, then **Save** and **Activate**.
7. **Place it on the screen**: open any Account → **Adapt → Edit Master Layout**
   (key-user adaptation) → add the mashup to the screen. A URL mashup can be
   shown as an embedded section/facet; to give it its own **tab**, add it as an
   embedded component on a new tab in the adaptation. Save & publish the
   adaptation (to all users or a business role).

### The other three

Same steps, changing the constant `type` and binding `id` to that screen's key
port:

| Screen       | `type`        | bind `id` to                       |
|--------------|---------------|------------------------------------|
| Account      | `account`     | Account/Customer port `UUID`       |
| Opportunity  | `opportunity` | Opportunity port `UUID`            |
| Sales Quote  | `quote`       | Sales Quote port `UUID`            |
| RFQ (custom) | `rfq`         | the custom RFQ object's `ObjectID` |

> If a screen's port exposes the key under a different field name, use the port
> preview to find the 32-hex UUID/ObjectID and bind `id` to that. Our panel
> accepts any C4C ObjectID in `id`.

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
