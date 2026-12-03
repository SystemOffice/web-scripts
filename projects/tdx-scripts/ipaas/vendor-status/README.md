# vendor-status (TDX iPaaS flow)

Brings vendor status pages that the System Statuses page (`services-status.js`) can't read on its own into
the same Statuspage.io-shaped feed it already renders. Some vendors publish a different JSON format (Google,
Salesforce, status.io); others publish the right format without the CORS headers a browser needs (LastPass on
Rootly). This flow fetches the vendor's feed server side, reshapes it, caches it and returns it.

It is the general version of [`ms-service-health`](../ms-service-health/README.md): same output shape, same
impact rule, same cache and security model, one flow for many vendors.

```
Browser (services-status.js)
  └─ GET .../startdirect/vccs/<app>/vendor-status?vendor=<key>   (anonymous, CORS-limited)
        └─ iPaaS flow
              ├─ <key> not in the allowlist → 400, nothing fetched
              ├─ cache for <key> under 5 minutes old → return it
              ├─ HTTP connector GET <the key's fixed URL>   (no credential)
              └─ reshape (transform.js) → cache → return
```

| File | Purpose |
| --- | --- |
| `transform.js` | The allowlist, each vendor's mapping rules and the output shape. **Deployed as-is**: `build-flow.js` copies it into the flow. |
| `transform.test.js` | `node --test ipaas/vendor-status/transform.test.js` |
| `samples.json` | Fake vendor responses in each vendor's real shape, covering every mapping rule. |
| `build-flow.js` | Generates the flow's steps from `transform.js` (see [Changing the flow](#changing-the-flow)). |

## Vendors

Checked against the live feeds on 2026-12-03.

| Key | CI(s) | Upstream | Why it needs the flow | Notes |
| --- | --- | --- | --- | --- |
| `google` | Google Workspace for Education (1358455) | `https://www.google.com/appsstatus/dashboard/incidents.json` | Google's own format | About a year of history. `components` are the affected products (Gmail, Google Drive, Google Calendar, Google Meet, Classroom, ...), so the CI can filter with `#service=`. |
| `lastpass` | LastPass (1358351) | `https://status.lastpass.com/api/v2/incidents.json` | Statuspage.io format, but no CORS headers (Rootly) | Passed through with fields trimmed. No `components`. |
| `panopto` | Panopto (1358357) | `https://api.status.io/1.0/status/57c1fd57097aa14d7f0021cd` | status.io format | **Open incidents only**: status.io's public API has no history, so Panopto's past days stay green. Only incidents in "North America (NA)" (or with no region listed) are kept. |
| `salesforce` | Salesforce (1358290) | `https://api.status.salesforce.com/v1/incidents?instance=USA1372&limit=100` | Salesforce Trust format, reported per instance | Our org's instance is **USA1372** (Salesforce Setup > Company Information; confirmed 2026-12-03). Incidents on other pods are never published. |
| `exlibris` | Alma (1495707), Primo (1495709), RapidILL (1495712) | Ex Libris status REST API | ServiceNow portal, no Statuspage feed | **Pending** Ex Libris's API documentation and our environment names. |

Not handled, on purpose: Nelnet (custom page, no feed of any kind) and Acalog (the URL on the CI is Modern
Campus's corporate IT status page). Both keep working as plain links to the vendor's page.

## Mapping rules

Every vendor comes out as:

```json
{ "page": { "name": "...", "url": "https://...", "updated_at": "..." },
  "incidents": [{ "id", "name", "status", "impact", "created_at", "started_at", "updated_at",
                  "resolved_at", "shortlink", "components": [{ "name" }],
                  "incident_updates": [{ "body", "status", "created_at" }] }] }
```

Impact uses the same rule as ms-service-health (Microsoft: incident red, advisory blue), applied to each
vendor's own levels:

| Vendor | Red (`major`, disruption) | Blue (`minor`, notice) | Green (`none`) |
| --- | --- | --- | --- |
| Google | `SERVICE_OUTAGE` | `SERVICE_DISRUPTION` | `SERVICE_INFORMATION` |
| Salesforce | type `Disruption` | type `Degradation` | |
| status.io | 500 service disruption, 600 security issue | 300 degraded performance, 400 partial disruption | 100, 200 |
| Statuspage (LastPass) | the vendor's own `major` / `critical` | the vendor's own `minor` | the vendor's own `none` |

Other rules (all in `transform.js`):

- Resolved incidents older than 90 days are dropped (matches `UPTIME_BAR_DAYS`). Open ones always stay.
- `incident_updates` holds only the latest update, as plain text, at most 500 characters (it's shown on Active
  Notices cards).
- Every `shortlink` is an `https://` link. A vendor link that isn't one (for example `javascript:`) is replaced
  with the vendor's status page.
- Names: Google uses the line under its "Summary" or "Title" heading; Salesforce has no title, so the name is
  the impact type, the affected services and our instance, for example
  "Feature service disruption: MCGrowth (USA1372)". Google update text has its "Summary" / "Description" heading lines removed.

## Security

- **No open proxy.** The caller only chooses a key. The flow looks the key up in a fixed URL map (generated from
  `VENDOR_STATUS_CONFIG`) and passes only that URL to the HTTP connector; an unknown key (including
  `__proto__`-style names) returns 400 without any outbound request.
- **Public data only.** Every upstream is a vendor's public status feed: no credential, nothing about our tenant
  except the Salesforce instance key, which Salesforce already shows publicly on status.salesforce.com.
- **Same lock-down as ms-service-health:** Endpoint Security Everyone group (anonymous GET), CORS Allowed
  Origins `https://help.vccs.edu,https://systemoffice.github.io`, Response Headers off.

## Cache

Same read-through cache as ms-service-health: serve the cached feed when it's under **5 minutes** old; if the
vendor call fails, serve a cached feed up to **60 minutes** old, otherwise return 502
`{"error":"Vendor status is unavailable"}`. The page then falls back to a plain link to the vendor's page.

**One Shared Data property per vendor** (`VendorStatusCache_google`, `VendorStatusCache_lastpass`, ...), not one
property for all of them: the page asks for every vendor at the same moment on load, so a single shared property
would be overwritten by whichever request finished last.

## Using it on a CI

Set the CI's Vendor Status URL (attribute 157626) to the endpoint with its key, plus an optional `#service=`
filter on `components`:

```
https://us.ipaas.teamdynamix.com/tdapp/app/flow/api/v1/startdirect/vccs/prod/vendor-status?vendor=google#service=Gmail,Google Drive,Google Calendar,Google Meet,Classroom
https://us.ipaas.teamdynamix.com/tdapp/app/flow/api/v1/startdirect/vccs/prod/vendor-status?vendor=lastpass
```

The page treats any `/startdirect/` URL as a full feed (no `/api/v2/incidents.json` appended), keeps the
`?vendor=` query, and never sends the `#service=` fragment, so all CIs on one vendor share one request.

After changing a CI, refresh the report cache once:
`.../startdirect/vccs/prod/tdx-get-report?reportID=297939&cache=false`. tdx-get-report otherwise keeps serving
its cached copy, which has no expiry.

## How the flow is built

Native steps for everything except the reshape, so routing, caching and errors are visible in the designer:

1. `vendor` = http query param `vendor`; `upstreamUrl` = the key's URL from the fixed map, or empty.
2. If `upstreamUrl` is empty: end with `{"error":"Unknown vendor"}`, status 400.
3. Load all four `VendorStatusCache_<key>` Shared Data properties; `cacheText` = the requested vendor's one;
   `cacheAgeMinutes` from its `page.updated_at`.
4. If the cache is under 5 minutes old: return it (200).
5. HTTP connector (`HTTP`, GET, response type **Text**) to `upstreamUrl`.
   - On success: `transformed` = the `transform.js` script run on the body (empty if the body isn't the vendor's
     format). If not empty: return it and save it to that vendor's Shared Data property.
   - On error, or an unexpected body: fall through.
6. If the cache is under 60 minutes old: return it (200). Otherwise `{"error":"Vendor status is unavailable"}`, 502.

## Changing the flow

Edit `transform.js` (and its tests), never the script inside the designer. Then:

```
node --test ipaas/vendor-status/transform.test.js
node ipaas/vendor-status/build-flow.js <shared-data-pids.json> > flow-snippet.js
```

`shared-data-pids.json` maps each key to that app's Shared Data PId (see below). In the flow (it needs one
"connect to" HTTP GET step with response type Text), open flow menu > Edit/Import Flow, run `flow-snippet.js` in
the browser console, click Import, test, publish. The snippet keeps the flow's own FlowInfo, HTTP and End steps
and replaces the rest. Adding a vendor means a new entry in
`VENDOR_STATUS_CONFIG` (and a format function if it isn't one of the four), a new Shared Data property, and a
regenerate.

## Current deployment

| Piece | Where |
| --- | --- |
| Sandbox / test flow | "Vendor Status" (`vendor-status`, flow 53804) in "Gregory Nowotarski Sandbox" (`ctdx-gn`), published v2. Endpoint `https://us.ipaas.teamdynamix.com/tdapp/app/flow/api/v1/startdirect/vccs/ctdx-gn/vendor-status`. Everyone access group; CORS `https://help.vccs.edu,https://systemoffice.github.io`. |
| Sandbox cache (Shared Data, Application, Property) | `VendorStatusCache_google` 2106 (`045d5488-9502-4968-8e7a-6543aae39c64`), `_lastpass` 2107 (`fc8c09cb-e4f2-454c-86da-9316f57f6821`), `_panopto` 2108 (`0eda9428-4ba2-4521-8d78-7bed50f7f918`), `_salesforce` 2109 (`2c352a8c-9844-4056-a8fb-6a10d0db4875`). |
| Connector | Built-in "HTTP" connector (ID 3190), GET, no credential. |
| Production | Not yet. Copy the same way as ms-service-health: create the four Shared Data properties in the production app, regenerate with their PIds, import into a new flow there, add the Everyone group, publish. |
