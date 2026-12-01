/**
 * transform.js  (iPaaS flow: ms-service-health)
 *
 * REFERENCE SPEC, NOT DEPLOYED. The live flow is built from native iPaaS
 * steps (see README.md). This file is the written-down contract for those
 * steps: the allowlist, the mapping rules and the output shape, with tests
 * (transform.test.js). When you change a rule in the flow, change it here
 * too and rerun the tests, so the two never drift.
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
 * security boundary; change them in the flow (and here), not in the page.
 *
 * Kept as ES5 so it can still be pasted into an iPaaS JavaScript step if the
 * native steps are ever replaced (that engine has no async/await, arrow
 * functions or btoa), per TDX Solutions Q&A
 * https://solutions.teamdynamix.com/TDClient/1965/Portal/Questions/Details/129630
 */

var MS_SERVICE_HEALTH_CONFIG = {
    // Graph `service` names to publish (case-insensitive exact match).
    // Must match the flow's "When issue passes filters" condition. Names
    // checked against live Graph data on 2026-11-30 (Graph says
    // "Microsoft OneDrive", not "OneDrive for Business"). "Microsoft Entra"
    // had no issues in that data; it stays so Entra ID outages show up.
    allowedServices: [
        'Exchange Online',
        'Microsoft Teams',
        'SharePoint Online',
        'Microsoft OneDrive',
        'Microsoft Entra',
        'Microsoft 365 suite',
        'Microsoft 365 apps',
        'Microsoft 365 for the web'
    ],
    // Only Microsoft-originated issues. `customer` and `thirdParty` origins
    // can describe our own tenant, so they never go to the public page.
    allowedOrigins: ['microsoft'],
    // Microsoft's two classifications, both published: an incident ("the
    // service or a major function of the service is unavailable") is red,
    // an advisory ("affecting some users, but the service is still
    // available") is blue. See msshMapImpact.
    allowedClassifications: ['incident', 'advisory'],
    // Resolved issues older than this are dropped (matches UPTIME_BAR_DAYS).
    historyDays: 90,
    // Open issues Microsoft hasn't updated in this many days are dropped.
    // Microsoft sometimes never closes an issue (one "service degradation"
    // from July had no update since August), which would otherwise sit in
    // Active Notices and color every day since it started.
    staleOpenDays: 14,
    // Drop admin-only issues (title starts "Admins..." or "Some admins..."
    // and never mentions users). Checked against live data 2026-11-30:
    // Graph's featureGroup is not reliable for this ("Administration" and
    // "Portal" also hold user-facing outages), so the title is used.
    dropAdminOnly: true,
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

/**
 * msshMapImpact(issue)
 * Uses Microsoft's own classification, the only severity Graph provides:
 * an incident ("the service or a major function of the service is
 * unavailable") is a disruption (red, "major"); anything else is a notice
 * (blue, "minor"), matching this page's Disruption / outage and Service
 * notice. Statuspage vendors' own impact is used the same way.
 */
function msshMapImpact(issue) {
    return String(issue.classification || '').toLowerCase() === 'incident' ? 'major' : 'minor';
}

/** True for issues only admins notice, e.g. "Some admins' usage reports may be delayed". */
function msshIsAdminOnly(issue) {
    var title = String(issue.title || '');
    return /^(some\s+)?admins?\b/i.test(title) && !/\busers?\b/i.test(title);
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
    var staleCutoff = now - cfg.staleOpenDays * 24 * 60 * 60 * 1000;
    var issues = msshIssues(graphResponse);
    var incidents = [];

    for (var i = 0; i < issues.length; i++) {
        var issue = issues[i] || {};
        if (!msshInList(issue.service, cfg.allowedServices)) continue;
        if (!msshInList(issue.origin, cfg.allowedOrigins)) continue;
        if (!msshInList(issue.classification, cfg.allowedClassifications)) continue;
        if (cfg.dropAdminOnly && msshIsAdminOnly(issue)) continue;

        var status = msshMapStatus(issue);
        if (status === null) continue;

        var resolved = status === 'resolved' || status === 'postmortem';
        var resolvedAt = resolved ? (issue.endDateTime || issue.lastModifiedDateTime || null) : null;
        var lastSeen = msshTime(resolvedAt || issue.lastModifiedDateTime || issue.startDateTime);
        if (resolved && !(lastSeen >= cutoff)) continue;
        if (!resolved && !(msshTime(issue.lastModifiedDateTime) >= staleCutoff)) continue;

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

// Node (tests) only.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        transformServiceHealth: transformServiceHealth,
        MS_SERVICE_HEALTH_CONFIG: MS_SERVICE_HEALTH_CONFIG
    };
}
