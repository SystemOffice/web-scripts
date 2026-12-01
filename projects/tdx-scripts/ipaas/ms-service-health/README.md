# ms-service-health (TDX iPaaS flow)

Brings Microsoft 365 service health into the System Statuses page
(`services-status.js`). Microsoft only publishes tenant service health through
Microsoft Graph, which needs an app token, so this flow holds the credential,
calls Graph, and returns a trimmed, Statuspage.io-shaped feed the page already
knows how to render.

```
Browser (services-status.js)
  └─ GET .../startdirect/vccs/prod/ms-service-health        (anonymous)
        └─ iPaaS flow: Graph GET /admin/serviceAnnouncement/issues  (app token)
              └─ transform.js: allowlist + trim + reshape
```

| File | Purpose |
| --- | --- |
| `transform.js` | ES5 script for the flow's JavaScript step. The allowlist lives here. |
| `transform.test.js` | `node --test ipaas/ms-service-health/transform.test.js` |
| `sample-graph-response.json` | Fake Graph body covering every filter rule. Use it to test the flow before Graph is wired up. |

## 1. Entra app registration (Microsoft admin)

1. Register an app, for example `TDX iPaaS - Service Health (read)`. Single tenant, no redirect URI.
2. API permissions: Microsoft Graph, **Application** permission `ServiceHealth.Read.All` only. Grant admin consent.
3. Credential: a certificate if the iPaaS Graph credential accepts one; otherwise a client secret with a short
   expiry (6 to 12 months). Put a renewal reminder on the team calendar two weeks before expiry and note the
   app's object ID in the reminder.
4. Hand over tenant ID, client ID and the secret through a secure channel. The secret is stored only in iPaaS.

## 2. iPaaS connection

Create a Microsoft Graph OAuth2 connection (client credentials) with the tenant ID, client ID and secret, and
scope `https://graph.microsoft.com/.default`. Name it so it is obviously read-only, for example
`MS Graph - ServiceHealth.Read.All`. Do not reuse a broader Graph connection for this flow.

Quick test from the connection or a scratch flow:
`GET https://graph.microsoft.com/v1.0/admin/serviceAnnouncement/healthOverviews?$select=service`.
Compare the returned `service` names with `allowedServices` in `transform.js` and fix any spelling
differences before publishing (Entra in particular has had several names).

## 3. The flow (v1: live call)

Name `ms-service-health`, environment `prod`, so the endpoint matches the existing report flow pattern:
`https://us1.teamdynamix.com/tdapp/app/flow/api/v1/startdirect/vccs/prod/ms-service-health`

| # | Step | Settings |
| --- | --- | --- |
| 1 | API trigger | GET, no inputs. Same trigger style as `tdx-get-report`. |
| 2 | HTTP request (Graph connection) | `GET https://graph.microsoft.com/v1.0/admin/serviceAnnouncement/issues?$select=id,title,service,classification,origin,status,isResolved,startDateTime,endDateTime,lastModifiedDateTime` with header `Prefer: odata.maxpagesize=1000` |
| 3 | Paging check | If the body has `@odata.nextLink`, call it and append its `value` array. With a 1000 page size this should not trigger; log it if it does. |
| 4 | JavaScript | Paste all of `transform.js`, then end with `return transformServiceHealth(<Graph body from step 2>);` bound to your step's input variable. |
| 5 | Response | Return step 4's object as the response body (JSON). |
| 6 | Error branch | If step 2 fails, return an error status with a short message only, never Graph's error body. Do **not** return `{ "incidents": [] }`: the page would read that as "all clear". |

Notes:
- `$select` keeps `posts` (the large part) out of the payload. If Graph rejects `$select` on this endpoint,
  drop it; the transform still strips those fields.
- The JavaScript step runs an older engine (no `async`, no arrow functions, no `btoa`). `transform.js` is
  checked to parse as ES5, so keep edits in that style.
- What leaves the flow: `id, name, status, impact, created_at, started_at, updated_at, resolved_at, shortlink,
  components[].name`, plus `page.name/url/updated_at`. That is the whole public surface.

### Mapping rules (in `transform.js`)

| Graph | Feed |
| --- | --- |
| `service` not in allowlist | dropped |
| `origin` other than `microsoft` | dropped (customer/third-party issues can describe our tenant) |
| `status: falsePositive` | dropped |
| `classification: incident` / `advisory` | `impact: major` (red) / `minor` (blue) |
| open issue `status` | snake_case of Microsoft's status, shown as e.g. "Service Degradation" |
| `isResolved: true` | `status: resolved`, `resolved_at = endDateTime` |
| `postIncidentReviewPublished` | `status: postmortem` |
| resolved more than 90 days ago | dropped; open issues are always kept |
| links | `https://status.cloud.microsoft` (public; admin center links don't work for students) |

## 4. Point catalog services at the feed

Set the service's **Vendor Status URL** (column 157626) to the endpoint, optionally with a `#service=` filter
holding the Graph service name:

```
https://us1.teamdynamix.com/tdapp/app/flow/api/v1/startdirect/vccs/prod/ms-service-health#service=Exchange Online
https://us1.teamdynamix.com/tdapp/app/flow/api/v1/startdirect/vccs/prod/ms-service-health#service=Microsoft Teams
```

The fragment never reaches iPaaS, so every Microsoft service on the page shares **one** flow run per page
load. Without a fragment, a service shows all allowlisted Microsoft incidents (useful for a single
"Microsoft 365" catalog entry).

## 5. v2: snapshot cache (optional, after v1 is live)

v1 makes one Graph call and one metered run per open tab every 10 minutes (on top of the two report runs
the page already makes). If run counts or Graph throttling become a concern, split it:

- `ms-service-health-poll`: scheduled every 10 minutes, steps 2 to 4 above, stores the transformed feed.
- `ms-service-health`: API trigger that only reads the stored feed and returns it.

This needs somewhere in iPaaS to persist the snapshot between runs. Pick the store once the storage options
in our iPaaS tenant are confirmed; the transform and the page don't change.

## Test checklist

- [ ] `node --test ipaas/ms-service-health/transform.test.js` passes.
- [ ] Flow run with `sample-graph-response.json` pasted in place of step 2 returns 4 incidents
      (EX100006, OD100005, TM100007, ID100008 kept; PB, EX100002, TM100003, SP100004 dropped).
- [ ] Live run: response contains no `posts`, `details`, `feature` or `impactDescription`.
- [ ] Endpoint called from a teamdynamix.com page returns CORS headers like `tdx-get-report` does.
- [ ] Break the secret on purpose: the endpoint returns an error, and the page shows the TDX data with the
      Microsoft panel simply missing.
