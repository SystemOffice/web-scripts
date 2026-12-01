/**
 * transform.js  (iPaaS flow: ms-service-health)
 *
 * Turns a Microsoft Graph service health response
 * (GET /v1.0/admin/serviceAnnouncement/issues) into a Statuspage.io-shaped
 * incidents feed that services-status.js already knows how to render:
 *
 *   { page: { name, url, updated_at },
 *     incidents: [{ id, name, status, impact, created_at, started_at,
 *                   updated_at, resolved_at, shortlink, components }] }
 *
 * The flow's API endpoint can be called anonymously, so whatever this
 * returns is effectively public. Only the fields below leave the flow:
 * Graph `posts`, `details`, `feature`, `featureGroup` and `impactDescription`
 * are never copied. The service allowlist and origin filter are the
 * security boundary; change them here, not in the page.
 *
 * Written as ES5 on purpose: the iPaaS JavaScript step runs an older engine
 * (no async/await, no arrow functions, no btoa), per TDX Solutions Q&A
 * https://solutions.teamdynamix.com/TDClient/1965/Portal/Questions/Details/129630
 */

var MS_SERVICE_HEALTH_CONFIG = {
    // Graph `service` names to publish (case-insensitive exact match).
    // Confirm the exact strings once with
    // GET /v1.0/admin/serviceAnnouncement/healthOverviews?$select=service
    allowedServices: [
        'Exchange Online',
        'Microsoft Teams',
        'SharePoint Online',
        'OneDrive for Business',
        'Microsoft Entra'
    ],
    // Only Microsoft-originated issues. `customer` and `thirdParty` origins
    // can describe our own tenant, so they never go to the public page.
    allowedOrigins: ['microsoft'],
    // Resolved issues older than this are dropped (matches UPTIME_BAR_DAYS).
    historyDays: 90,
    // Public page (no sign-in) used for every link, since the admin center
    // links in Graph are not reachable by students or staff.
    pageName: 'Microsoft 365',
    pageUrl: 'https://status.cloud.microsoft'
};

/** camelCase Graph enum -> snake_case, e.g. serviceDegradation -> service_degradation */
function msshToSnake(value) {
    return String(value || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function msshInList(value, list) {
    var v = String(value || '').toLowerCase();
    for (var i = 0; i < list.length; i++) {
        if (String(list[i]).toLowerCase() === v) return true;
    }
    return false;
}

function msshTime(value) {
    if (!value) return NaN;
    return new Date(value).getTime();
}

/**
 * msshIssues(input)
 * Accepts the raw Graph body (object or JSON string), its `value` array, or
 * several pages' `value` arrays already concatenated.
 */
function msshIssues(input) {
    var data = typeof input === 'string' ? JSON.parse(input) : input;
    if (data && Object.prototype.toString.call(data) === '[object Array]') return data;
    if (data && Object.prototype.toString.call(data.value) === '[object Array]') return data.value;
    throw new Error('Graph response has no issues array');
}

/**
 * msshMapStatus(issue)
 * Resolved issues use the Statuspage.io words the page treats as inactive
 * ("resolved", "postmortem"). Open issues keep Microsoft's own status
 * (investigating, service_degradation, restoring_service, ...), which the
 * page renders as "Service Degradation" and so on. Returns null for issues
 * that should not be shown at all (false positives).
 */
function msshMapStatus(issue) {
    var status = String(issue.status || '');
    if (status === 'falsePositive') return null;
    if (status === 'postIncidentReviewPublished') return 'postmortem';
    if (issue.isResolved === true) return 'resolved';
    return msshToSnake(status) || 'investigating';
}

/** Incidents are a disruption (red); advisories are a notice (blue). */
function msshMapImpact(issue) {
    return String(issue.classification || '').toLowerCase() === 'incident' ? 'major' : 'minor';
}

/**
 * transformServiceHealth(graphResponse, nowIso, config)
 * - graphResponse: Graph body, its `value` array, or a JSON string of either.
 * - nowIso: optional ISO timestamp for "now" (tests); defaults to the clock.
 * - config: optional override of MS_SERVICE_HEALTH_CONFIG.
 * Returns the Statuspage.io-shaped feed, newest incident first.
 */
function transformServiceHealth(graphResponse, nowIso, config) {
    var cfg = config || MS_SERVICE_HEALTH_CONFIG;
    var now = nowIso ? msshTime(nowIso) : new Date().getTime();
    var cutoff = now - cfg.historyDays * 24 * 60 * 60 * 1000;
    var issues = msshIssues(graphResponse);
    var incidents = [];

    for (var i = 0; i < issues.length; i++) {
        var issue = issues[i] || {};
        if (!msshInList(issue.service, cfg.allowedServices)) continue;
        if (!msshInList(issue.origin, cfg.allowedOrigins)) continue;

        var status = msshMapStatus(issue);
        if (status === null) continue;

        var resolved = status === 'resolved' || status === 'postmortem';
        var resolvedAt = resolved ? (issue.endDateTime || issue.lastModifiedDateTime || null) : null;
        var lastSeen = msshTime(resolvedAt || issue.lastModifiedDateTime || issue.startDateTime);
        if (resolved && !(lastSeen >= cutoff)) continue;

        incidents.push({
            id: String(issue.id || ''),
            name: String(issue.title || ''),
            status: status,
            impact: msshMapImpact(issue),
            created_at: issue.startDateTime || null,
            started_at: issue.startDateTime || null,
            updated_at: issue.lastModifiedDateTime || null,
            resolved_at: resolvedAt,
            shortlink: cfg.pageUrl,
            components: [{ name: String(issue.service || '') }]
        });
    }

    incidents.sort(function (a, b) {
        return (msshTime(b.started_at) || 0) - (msshTime(a.started_at) || 0);
    });

    return {
        page: { name: cfg.pageName, url: cfg.pageUrl, updated_at: new Date(now).toISOString() },
        incidents: incidents
    };
}

// Node (tests) only; the iPaaS step ignores this.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        transformServiceHealth: transformServiceHealth,
        MS_SERVICE_HEALTH_CONFIG: MS_SERVICE_HEALTH_CONFIG
    };
}
