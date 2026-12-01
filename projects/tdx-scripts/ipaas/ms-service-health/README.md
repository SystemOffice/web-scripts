# ms-service-health (TDX iPaaS flow)

Brings Microsoft 365 service health into the System Statuses page
(`services-status.js`). Microsoft only publishes tenant service health through
Microsoft Graph, which needs an app token, so this flow holds the credential,
calls Graph, and returns a trimmed, Statuspage.io-shaped feed the page already
knows how to render.

```
Browser (services-status.js)
  └─ GET .../startdirect/vccs/<app>/ms-service-health            (anonymous, CORS-limited)
        └─ iPaaS flow (native steps)
              ├─ connector "MS Graph - Service Health"           (preset shared credential)
              │     GET /v1.0/admin/serviceAnnouncement/issues
              └─ for each issue: allowlist + 90-day window + reshape
```

| File | Purpose |
| --- | --- |
| `transform.js` | Reference spec of the flow's rules (allowlist, mapping, output shape). **Not deployed.** Keep it in step with the flow. |
| `transform.test.js` | `node --test ipaas/ms-service-health/transform.test.js` |
| `sample-graph-response.json` | Fake Graph body covering every filter rule. |

## Current deployment

| Piece | Where |
| --- | --- |
| Production flow | "MS Service Health" (`ms-service-health`, flow 53697) in "Production Flows - System Office/Shared" (`vccs/prod`), added directly to the production app like `tdx-get-report` (not through the managed app's reference). Published v2 = sandbox v7 (cache). |
| Production endpoint | `https://us.ipaas.teamdynamix.com/tdapp/app/flow/api/v1/startdirect/vccs/prod/ms-service-health` |
| Sandbox / test flow | Flow 53574 in "Gregory Nowotarski Sandbox" (`ctdx-gn`), endpoint `.../startdirect/vccs/ctdx-gn/ms-service-health`. Make and test changes here first, then copy the definition to production (flow menu > Edit/Import Flow) and republish. |
| Cache (Shared Data) | `MSServiceHealthCache`, Application scope, single Property holding the feed as JSON text. Production ID 2099, sandbox ID 2098. Each app has its own, so the copied definition's `appValueDefPId` must be changed to the target app's Shared Data PId before importing. |
| Connector definition | "MS Graph - Service Health" (custom REST, ID 5746). Security: Admins only. Referenced by its connector UID, so both flows use the same one. |
| Credential | Shared credential "SO MS Graph - ServiceHealth.Read.All" (Microsoft Graph - Application), preset on the connector through Configuration > Credentials Override, so flows never pick or see it. |

Copying the definition between apps keeps the trigger and CORS origins, but not the flow's access groups: add
the Everyone group on the target flow (API Management > Endpoint Security) before publishing.

## 1. Entra app registration (Microsoft admin)

1. Register an app, single tenant, no redirect URI.
2. API permissions: Microsoft Graph, **Application** permission `ServiceHealth.Read.All` only. Grant admin consent.
3. Credential: a certificate if possible, otherwise a client secret with a short expiry (6 to 12 months).
   Put a renewal reminder on the team calendar two weeks before expiry.
4. Hand over tenant ID, client ID and secret through a secure channel. The secret is stored only in iPaaS.

## 2. Shared credential

iPaaS > Shared Credentials > Microsoft Graph - Application, with the tenant ID, client ID and secret and scope
`https://graph.microsoft.com/.default`. Name it so it is obviously read-only. Do not reuse a broader Graph
credential.

## 3. Connector definition

Custom REST connector "MS Graph - Service Health":

- Endpoint Root: `https://graph.microsoft.com/v1.0`
- Configuration > Credentials Override: the shared credential above (preset, so the flow step has no
  credential picker).
- Security: Admins only.
- One action, **List Service Health Issues**:
  `GET /admin/serviceAnnouncement/issues?$select=id,title,service,classification,origin,status,isResolved,startDateTime,endDateTime,lastModifiedDateTime,feature,featureGroup`
  with header `Prefer: odata.maxpagesize=1000` (read-only, hidden). `$select` keeps `posts` and
  `impactDescription` out of the payload entirely. `feature`/`featureGroup` are only there for diagnosing
  filters; they never leave the flow.
- **Changing an action's path changes its identity.** Every flow step that uses it fails with "The specified
  Action is not allowed or was not found", including the published version, until you re-select the action in
  the step (the data model is kept) and republish. Plan path edits together with a republish.

## 4. The flow (native steps)

Trigger: Webhook (GET) plus Manual for testing.

| Order | Step | What it does |
| --- | --- | --- |
| 1 | data `MSServiceHealthCache` | Application Shared Data (see section 6). |
| 2 | if "When cache is fresh" | Inline script: the cache parses and its `page.updated_at` is under 5 minutes old. If so, parse it into `cachedFinalIncidents` and end with it (status 200). No Graph call. |
| 3 | group `finalIncidents` | `page` = { name "Microsoft 365", url `https://status.cloud.microsoft`, updated_at = now (format O) } plus an `incidents` table. This group is the flow's result. |
| 4 | connector: List Service Health Issues | Data model set from a live run ("Set Data Model"). |
| 5 | table `incidents` | Working table: id, name, status, impact, created_at, started_at, updated_at, resolved_at, shortlink, components[name]. |
| 6 | for each `issue` in `Response.value` | |
| 7 | if "When issue passes filters" | `issue.origin = "microsoft"`, `issue.service` in the allowlist, not a false positive, not resolved more than 90 days ago, not open without an update for 14 days, and not admin-only (see mapping rules). |
| 8 | add to `incidents` | Field mapping below. Inline scripts must say `issue.status`, `issue.classification` and so on; bare names fail. |
| 9 | sort `incidents` | `started_at` descending (datetime). |
| 10 | copy rows into `finalIncidents.incidents` | |
| 11 | set `MSServiceHealthCache` | `toJson(finalIncidents)`, so the next 5 minutes of requests are served from the cache. |
| 12 | failure branch of step 4 | First, if the cache is under 60 minutes old, end with it (status 200). Otherwise end with `{"error":"Microsoft service health is unavailable"}`, status 502. Never `{ "incidents": [] }`, which the page would read as "all clear". |

Endpoint Security (API Management): access group **Everyone** (anonymous), default rate limit. Advanced Security
> CORS Allowed Origins: `https://help.vccs.edu,https://systemoffice.github.io` (the TDX portal and the GitHub
Pages test copy). Response Headers stays off; CORS is handled by Advanced Security, the same as `tdx-get-report`.

### Allowlist

`Exchange Online`, `Microsoft Teams`, `SharePoint Online`, `Microsoft OneDrive`, `Microsoft Entra`,
`Microsoft 365 suite`, `Microsoft 365 apps`, `Microsoft 365 for the web`.

Names are exact Graph `service` values (checked against live data 2026-11-30; Graph says "Microsoft OneDrive",
not "OneDrive for Business"). The endpoint is anonymous, so this list is the security boundary: a service not
listed here never leaves the flow.

### Mapping rules

| Graph | Feed |
| --- | --- |
| `service` not in allowlist | dropped |
| `origin` other than `microsoft` | dropped (customer/third-party issues can describe our tenant) |
| `status: falsePositive` | dropped |
| title starts "Admins"/"Some admins" and never mentions users | dropped (admin-only, e.g. delayed usage reports) |
| `classification: incident` | `impact: major` (red, Disruption / outage) |
| `classification: advisory` | `impact: minor` (blue, Service notice) |
| open issue `status` | snake_case of Microsoft's status, shown as e.g. "Service Degradation" |
| `isResolved: true` | `status: resolved`, `resolved_at = endDateTime` |
| `postIncidentReviewPublished` | `status: postmortem` |
| resolved more than 90 days ago | dropped |
| open but not updated by Microsoft in 14 days | dropped (stale; Microsoft sometimes never closes an issue, e.g. one open since July with no update since August) |
| `shortlink` | `https://status.cloud.microsoft` (public; admin center links don't work for students) |
| `components` | `[{ "name": issue.service }]`, used by the page's `#service=` filter |

Why this mapping: Graph gives no severity, only Microsoft's own classification. Microsoft defines an incident as
"the service or a major function of the service is unavailable" and an advisory as "affecting some users, but the
service is still available", which match this page's Disruption / outage (red) and Service notice (blue). Using
the vendor's own classification is how the page already treats Statuspage vendors (their `major`/`critical`
impact is red, `minor` is blue). We do not infer severity from title wording.

Options tried on 2026-11-30 and not kept (last 90 days, Email / Office 365):
- v1: same colors, before the admin filter: more admin-only noise.
- v2: everything blue: hid real outages such as the worldwide Nov 12, 2026 incident (MO1550821).
- v3/v4: incidents only: 55 / 33 red days, but advisories (54 of 93 issues) were invisible.
- v5: incidents red and advisories blue: Email 55 red, 31 blue, 4 green; Office 365 33 red, 57 blue;
  Entra 90 green. For comparison, Canvas showed 5 red, 17 blue, 68 green.
- v6 (current): v5 plus a 14-day timeout for open issues, so stale items leave Active Notices.
- Documented alternative if Email reads as too red: show incidents scoped to "Some users ..." as blue
  (about 7 red days for Email, 20 for Office 365).
`featureGroup` was tried for the admin filter and rejected: "Administration" and "Portal" also hold real user
outages.

Public surface: `page.name/url/updated_at` and `id, name, status, impact, created_at, started_at, updated_at,
resolved_at, shortlink, components[].name`. Nothing else.

## 5. Point catalog services at the feed

The page reads each service's **Vendor Status URL** (column 157626 in report 297939). A URL containing
`/startdirect/` or ending in `.json` is fetched as-is; anything else is treated as a Statuspage.io base URL.
Add `#service=` with one or more Graph service names, comma-separated:

| Configuration item (SO Assets/CIs) | Vendor Status URL (`<endpoint>` = production endpoint above) |
| --- | --- |
| Microsoft Email Services | `<endpoint>#service=Exchange Online` |
| Microsoft Entra ID | `<endpoint>#service=Microsoft Entra` |
| Microsoft Office 365 | `<endpoint>#service=Microsoft Teams,SharePoint Online,Microsoft OneDrive,Microsoft 365 suite,Microsoft 365 apps,Microsoft 365 for the web` |

The fragment never reaches iPaaS, so all three services share **one** flow run per page load. Without a
fragment a service shows every allowlisted Microsoft issue.

## 6. Cache

The endpoint is anonymous, so request volume is not ours to control. The flow is a read-through cache (the
same pattern as `tdx-get-report` and its `ReportCache`):

- A request within 5 minutes of the last Graph fetch gets the stored copy (`page.updated_at` shows when it was
  fetched). Graph is called at most about once per 5 minutes, however many requests arrive.
- After 5 minutes, the next request calls Graph, saves the new feed and returns it.
- If Graph or the credential fails, a copy up to 60 minutes old is still returned; after that the flow returns
  502 and the page hides the Microsoft panel rather than show stale data.
- Nothing runs when nobody visits, unlike a scheduled poller.

Measured on 2026-12-01: fresh fetch about 4.5 s, cached response 0.4 to 0.9 s, cached and live responses
identical field for field, and the cache refreshed on the first request after 5 minutes. The 60-minute
fallback has not been forced in production (that would mean breaking the shared credential).

## Test checklist

- [x] `node --test ipaas/ms-service-health/transform.test.js` passes.
- [x] Live flow test: only the 10 incident fields, no `posts`/`details`/`feature`/`impactDescription`.
- [x] Fetch from a help.vccs.edu page succeeds (CORS), returns JSON with no duplicate ids.
- [x] After moving to `vccs/prod`: fetch from help.vccs.edu returns the same feed as sandbox.
- [x] Cache: repeat calls within 5 minutes return the same `page.updated_at`; the first call after 5 minutes refreshes it.
- [ ] Set the three Vendor Status URLs, load the page, and confirm each Microsoft row shows only its services.
- [ ] Break the credential on purpose: the endpoint returns 502 and the page shows the TDX data with the
      Microsoft panel missing (not "all clear").
