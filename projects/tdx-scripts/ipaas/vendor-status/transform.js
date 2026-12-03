/**
 * transform.js  (iPaaS flow: vendor-status)
 *
 * DEPLOYED AS-IS. build-flow.js copies this file (minus this comment and the
 * Node export) into the flow's "transformed" step, so the flow runs exactly
 * the code the tests (transform.test.js) cover. Change rules here, rerun the
 * tests, regenerate with build-flow.js and re-import; never edit the script
 * inside the flow designer.
 *
 * Some vendors publish status data that the System Statuses page
 * (services-status.js) can't read directly: a different JSON format, or the
 * right format without the CORS headers a browser needs. This flow fetches
 * those feeds server side and returns the same Statuspage.io-shaped feed the
 * page already renders, one vendor per request:
 *
 *   GET .../startdirect/vccs/<app>/vendor-status?vendor=<key>
 *
 *   { page: { name, url, updated_at },
 *     incidents: [{ id, name, status, impact, created_at, started_at,
 *                   updated_at, resolved_at, shortlink, components,
 *                   incident_updates: [{ body, status, created_at }] }] }
 *
 * Security: the caller only picks a key from VENDOR_STATUS_CONFIG.vendors.
 * Each key's upstream URL is fixed here (and in the flow's connectors), so
 * the endpoint can't be used to fetch arbitrary URLs. An unknown key gets an
 * error, not a request.
 *
 * Impact follows the same rule as ms-service-health: the vendor's "service
 * unavailable" level is a disruption (red, "major"), its "degraded / some
 * users" level is a notice (blue, "minor"), and informational posts are
 * "none" (green).
 *
 * Kept as ES5 so it can be pasted into an iPaaS JavaScript step if needed
 * (that engine has no async/await, arrow functions or btoa), per TDX
 * Solutions Q&A
 * https://solutions.teamdynamix.com/TDClient/1965/Portal/Questions/Details/129630
 */

var VENDOR_STATUS_CONFIG = {
    // Resolved incidents older than this are dropped (matches UPTIME_BAR_DAYS).
    historyDays: 90,
    // Longest text kept from a vendor's latest update (shown on Active
    // Notices cards). Vendor updates can run to several paragraphs.
    maxUpdateLength: 500,
    vendors: {
        // Google Workspace Status Dashboard. Public JSON, CORS-open, but
        // Google's own format. Checked 2026-12-03: about a year of incidents,
        // each with affected_products (Gmail, Google Drive, ...), so CIs can
        // filter with #service=Gmail,Google Drive.
        google: {
            format: 'google',
            feedUrl: 'https://www.google.com/appsstatus/dashboard/incidents.json',
            pageName: 'Google Workspace Status Dashboard',
            pageUrl: 'https://www.google.com/appsstatus/dashboard/'
        },
        // LastPass moved to a Rootly status page. Rootly serves the
        // Statuspage.io format at the same path but without CORS headers,
        // so browsers can't read it. Passed through with fields trimmed.
        lastpass: {
            format: 'statuspage',
            feedUrl: 'https://status.lastpass.com/api/v2/incidents.json',
            pageName: 'LastPass',
            pageUrl: 'https://status.lastpass.com'
        },
        // Panopto's status.io page. The public API is CORS-open but in
        // status.io's format, and only lists incidents that are open right
        // now (no history), so past days stay green for Panopto. Only
        // incidents in our hosting region are kept.
        panopto: {
            format: 'statusio',
            feedUrl: 'https://api.status.io/1.0/status/57c1fd57097aa14d7f0021cd',
            pageName: 'Panopto',
            pageUrl: 'https://status.io/pages/57c1fd57097aa14d7f0021cd',
            containers: ['North America (NA)']
        },
        // Salesforce Trust. CORS-open, Salesforce's own format, reported per
        // instance (pod). `instances` must be our org's instance key(s) from
        // Setup > Company Information; the flow asks the API for those only.
        salesforce: {
            format: 'salesforce',
            feedUrl: 'https://api.status.salesforce.com/v1/incidents?instance={instance}&limit=100',
            pageName: 'Salesforce Trust',
            pageUrl: 'https://status.salesforce.com/instances/{instance}',
            instanceUrl: 'https://status.salesforce.com/incidents/{id}',
            instances: ['USA1372'] // our org's pod (Setup > Company Information), confirmed 2026-12-03
        }
        // exlibris: pending Ex Libris's status API documentation and our
        // environment names (Alma/Primo data center).
    }
};

/* ---------- shared helpers ---------- */

function vsTime(value) {
    if (!value) return NaN;
    return new Date(value).getTime();
}

function vsIsArray(value) {
    return Object.prototype.toString.call(value) === '[object Array]';
}

function vsParse(input) {
    return typeof input === 'string' ? JSON.parse(input) : input;
}

/** "performanceDegradation" or "SERVICE_OUTAGE" -> "Performance degradation" / "Service outage" */
function vsWords(value) {
    var s = String(value || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/_/g, ' ')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/^\s+|\s+$/g, '');
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "SERVICE_OUTAGE" or "serviceOutage" -> "service_outage" (the page shows it as "Service Outage") */
function vsSnake(value) {
    return vsWords(value).toLowerCase().replace(/ /g, '_');
}

/** Markdown-ish vendor text -> one plain paragraph, capped at maxLength. */
function vsPlain(text, maxLength) {
    var s = String(text || '')
        .replace(/\*\*|__|`/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\s+/g, ' ')
        .replace(/^\s+|\s+$/g, '');
    if (maxLength && s.length > maxLength) s = s.slice(0, maxLength - 1).replace(/\s+\S*$/, '') + '…';
    return s;
}

function vsInList(value, list) {
    var v = String(value || '').toLowerCase();
    for (var i = 0; i < list.length; i++) {
        if (String(list[i]).toLowerCase() === v) return true;
    }
    return false;
}

function vsFill(template, values) {
    return String(template).replace(/\{(\w+)\}/g, function (m, key) {
        return values[key] === undefined ? m : encodeURIComponent(values[key]);
    });
}

/** Keeps resolved incidents inside the history window; open ones always stay. */
function vsInWindow(incident, cutoff) {
    if (!incident.resolved_at) return true;
    return vsTime(incident.resolved_at) >= cutoff;
}

/* ---------- google ---------- */

/** Google impact levels -> Statuspage impact. */
function vsGoogleImpact(statusImpact) {
    var s = String(statusImpact || '').toUpperCase();
    if (s === 'SERVICE_OUTAGE') return 'major';
    if (s === 'SERVICE_DISRUPTION') return 'minor';
    return 'none';
}

/**
 * The line under Google's "Summary" or "Title" heading (Google writes both,
 * with or without a colon), else the first line that isn't a heading.
 */
function vsGoogleSummary(text) {
    var lines = String(text || '').split('\n');
    var heading = /^\s*\**\s*(summary|title|description)\s*:?\s*\**\s*$/i;
    for (var i = 0; i < lines.length - 1; i++) {
        var h = heading.exec(lines[i]);
        if (h && /^(summary|title)$/i.test(h[1]) && !heading.test(lines[i + 1]) && /\S/.test(lines[i + 1])) {
            return vsPlain(lines[i + 1], 200);
        }
    }
    for (var j = 0; j < lines.length; j++) {
        if (/\S/.test(lines[j]) && !heading.test(lines[j])) return vsPlain(lines[j], 200);
    }
    return '';
}

/**
 * Google's update text as one plain paragraph: drops Markdown headings
 * ("# Incident Report", "## Summary") and "Summary" / "Title" / "Description"
 * labels, whether on their own line or in front of the text.
 */
function vsGoogleBody(text, maxLength) {
    var lines = String(text || '').split('\n');
    // A label is bold, ends in a colon, or is the whole line; "Summary of the fix" is text.
    var label = /^\s*(\*\*\s*(summary|title|description)\s*:?\s*\*\*\s*:?|(summary|title|description)\s*:|(summary|title|description)\s*$)\s*/i;
    var kept = [];
    for (var i = 0; i < lines.length; i++) {
        if (/^\s*#/.test(lines[i])) continue;
        var line = lines[i].replace(label, '');
        if (/\S/.test(line)) kept.push(line);
    }
    return vsPlain(kept.join('\n'), maxLength);
}

function vsFromGoogle(data, vendor, cfg) {
    var list = vsParse(data);
    if (!vsIsArray(list)) throw new Error('Google response is not an incidents array');
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var g = list[i] || {};
        var latest = g.most_recent_update || (g.updates && g.updates[0]) || {};
        var products = g.affected_products || [];
        var components = [];
        for (var p = 0; p < products.length; p++) {
            if (products[p] && products[p].title) components.push({ name: String(products[p].title) });
        }
        if (!components.length && g.service_name) components.push({ name: String(g.service_name) });
        var resolved = !!g.end;
        out.push({
            id: String(g.id || ''),
            name: vsGoogleSummary(g.external_desc) || (String(g.service_name || 'Google Workspace') + ' ' + vsWords(g.status_impact).toLowerCase()),
            status: resolved ? 'resolved' : (vsSnake(g.status_impact) || 'investigating'),
            impact: vsGoogleImpact(g.status_impact),
            created_at: g.created || g.begin || null,
            started_at: g.begin || g.created || null,
            updated_at: g.modified || null,
            resolved_at: resolved ? g.end : null,
            shortlink: g.uri ? vendor.pageUrl + String(g.uri).replace(/^\/+/, '') : vendor.pageUrl,
            components: components,
            incident_updates: latest.text ? [{
                body: vsGoogleBody(latest.text, cfg.maxUpdateLength),
                status: resolved ? 'resolved' : vsSnake(latest.status),
                created_at: latest.when || latest.created || null
            }] : []
        });
    }
    return out;
}

/* ---------- statuspage (pass-through, trimmed) ---------- */

function vsFromStatuspage(data, vendor, cfg) {
    var body = vsParse(data);
    var list = body && body.incidents;
    if (!vsIsArray(list)) throw new Error('Statuspage response has no incidents array');
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var s = list[i] || {};
        var components = [];
        for (var c = 0; c < (s.components || []).length; c++) {
            if (s.components[c] && s.components[c].name) components.push({ name: String(s.components[c].name) });
        }
        var update = (s.incident_updates || [])[0];
        var status = String(s.status || 'investigating').toLowerCase();
        var inactive = status === 'resolved' || status === 'postmortem' || status === 'completed';
        out.push({
            id: String(s.id || ''),
            name: String(s.name || ''),
            status: status,
            impact: String(s.impact || 'none').toLowerCase(),
            created_at: s.created_at || null,
            started_at: s.started_at || s.created_at || null,
            updated_at: s.updated_at || null,
            // Some feeds leave resolved_at empty on resolved incidents.
            resolved_at: s.resolved_at || (inactive ? (s.updated_at || null) : null),
            shortlink: /^https?:\/\//i.test(String(s.shortlink || '')) ? s.shortlink : vendor.pageUrl,
            components: components,
            incident_updates: update && update.body ? [{
                body: vsPlain(update.body, cfg.maxUpdateLength),
                status: String(update.status || status).toLowerCase(),
                created_at: update.created_at || null
            }] : []
        });
    }
    return out;
}

/* ---------- status.io ---------- */

var VS_STATUSIO_STATE = { 100: 'investigating', 200: 'identified', 300: 'monitoring', 400: 'resolved' };

/** status.io status codes: 300 degraded, 400 partial disruption -> minor; 500 disruption, 600 security -> major. */
function vsStatusioImpact(code) {
    var n = Number(code);
    if (n >= 500) return 'major';
    if (n >= 300) return 'minor';
    return 'none';
}

function vsNewestMessage(messages, timeField) {
    var newest = null;
    for (var i = 0; i < (messages || []).length; i++) {
        var m = messages[i];
        if (m && (!newest || vsTime(m[timeField]) > vsTime(newest[timeField]))) newest = m;
    }
    return newest;
}

function vsFromStatusio(data, vendor, cfg) {
    var body = vsParse(data);
    var result = body && body.result;
    if (!result || !vsIsArray(result.incidents)) throw new Error('status.io response has no incidents array');
    var wanted = vendor.containers || [];
    var out = [];
    for (var i = 0; i < result.incidents.length; i++) {
        var inc = result.incidents[i] || {};
        var containers = inc.containers_affected || [];
        if (wanted.length && containers.length) {
            var inRegion = false;
            for (var k = 0; k < containers.length; k++) {
                if (containers[k] && vsInList(containers[k].name, wanted)) inRegion = true;
            }
            if (!inRegion) continue;
        }
        var latest = vsNewestMessage(inc.messages, 'datetime') || {};
        var status = VS_STATUSIO_STATE[latest.state] || 'investigating';
        var components = [];
        for (var c = 0; c < (inc.components_affected || []).length; c++) {
            var comp = inc.components_affected[c];
            if (comp && comp.name) components.push({ name: String(comp.name) });
        }
        out.push({
            id: String(inc._id || inc.id || ''),
            name: String(inc.name || ''),
            status: status,
            impact: vsStatusioImpact(latest.status),
            created_at: inc.datetime_open || null,
            started_at: inc.datetime_open || null,
            updated_at: latest.datetime || inc.datetime_open || null,
            resolved_at: status === 'resolved' ? (latest.datetime || null) : null,
            shortlink: vendor.pageUrl,
            components: components,
            incident_updates: latest.details ? [{
                body: vsPlain(latest.details, cfg.maxUpdateLength),
                status: status,
                created_at: latest.datetime || null
            }] : []
        });
    }
    return out;
}

/* ---------- salesforce ---------- */

function vsFromSalesforce(data, vendor, cfg) {
    var list = vsParse(data);
    if (!vsIsArray(list)) throw new Error('Salesforce response is not an incidents array');
    var instances = vendor.instances || [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var s = list[i] || {};
        var ours = [];
        for (var k = 0; k < (s.instanceKeys || []).length; k++) {
            if (vsInList(s.instanceKeys[k], instances)) ours.push(s.instanceKeys[k]);
        }
        // The API is already asked for our instance(s); this guards against
        // a misconfigured request publishing another org's pod.
        if (instances.length && !ours.length && !s.affectsAll) continue;

        var impacts = s.IncidentImpacts || [];
        var start = null;
        var end = null;
        var openImpact = false;
        for (var m = 0; m < impacts.length; m++) {
            var imp = impacts[m] || {};
            if (imp.startTime && (!start || vsTime(imp.startTime) < vsTime(start))) start = imp.startTime;
            if (!imp.endTime) openImpact = true;
            else if (!end || vsTime(imp.endTime) > vsTime(end)) end = imp.endTime;
        }
        var resolved = String(s.status || '').toLowerCase() === 'resolved';
        var disruption = String(s.type || '').toLowerCase() === 'disruption';
        var latest = vsNewestMessage(s.IncidentEvents, 'createdAt') || {};
        var what = impacts[0] && impacts[0].type ? vsWords(impacts[0].type) : vsWords(s.type || 'Incident');
        out.push({
            id: String(s.id || ''),
            // Salesforce has no title: impact type, affected services, our pod,
            // e.g. "Feature service disruption: MCGrowth (USA1372)".
            name: what + ((s.serviceKeys || []).length ? ': ' + s.serviceKeys.join(', ') : '') + (ours.length ? ' (' + ours.join(', ') + ')' : ''),
            status: resolved ? 'resolved' : (disruption ? 'service_disruption' : 'service_degradation'),
            impact: disruption ? 'major' : 'minor',
            created_at: s.createdAt || null,
            started_at: start || s.createdAt || null,
            updated_at: s.updatedAt || null,
            resolved_at: resolved ? (openImpact ? (s.updatedAt || null) : (end || s.updatedAt || null)) : null,
            shortlink: vsFill(vendor.instanceUrl, { id: s.id }),
            components: (s.serviceKeys || []).map(function (key) { return { name: String(key) }; }),
            incident_updates: latest.message ? [{
                body: vsPlain(latest.message, cfg.maxUpdateLength),
                status: resolved ? 'resolved' : 'investigating',
                created_at: latest.createdAt || null
            }] : []
        });
    }
    return out;
}

var VS_FORMATS = {
    google: vsFromGoogle,
    statuspage: vsFromStatuspage,
    statusio: vsFromStatusio,
    salesforce: vsFromSalesforce
};

/**
 * vendorRequestUrl(key, config)
 * The upstream URL the flow calls for a vendor key, or null for a key that
 * isn't allowlisted. Salesforce fills in the first configured instance.
 */
function vendorRequestUrl(key, config) {
    var cfg = config || VENDOR_STATUS_CONFIG;
    var vendor = Object.prototype.hasOwnProperty.call(cfg.vendors, String(key)) ? cfg.vendors[key] : null;
    if (!vendor) return null;
    return vsFill(vendor.feedUrl, { instance: (vendor.instances || [])[0] });
}

/**
 * transformVendorStatus(key, upstreamBody, nowIso, config)
 * - key: the ?vendor= value (must be in config.vendors).
 * - upstreamBody: the vendor's response body (object or JSON string).
 * - nowIso: optional ISO timestamp for "now" (tests); defaults to the clock.
 * - config: optional override of VENDOR_STATUS_CONFIG.
 * Returns the Statuspage.io-shaped feed, newest incident first.
 * Throws for an unknown key or a body that isn't the vendor's format.
 */
function transformVendorStatus(key, upstreamBody, nowIso, config) {
    var cfg = config || VENDOR_STATUS_CONFIG;
    var vendor = Object.prototype.hasOwnProperty.call(cfg.vendors, String(key)) ? cfg.vendors[key] : null;
    if (!vendor) throw new Error('Unknown vendor');
    var now = nowIso ? vsTime(nowIso) : new Date().getTime();
    var cutoff = now - cfg.historyDays * 24 * 60 * 60 * 1000;

    var all = VS_FORMATS[vendor.format](upstreamBody, vendor, cfg);
    var incidents = [];
    for (var i = 0; i < all.length; i++) {
        if (vsInWindow(all[i], cutoff)) incidents.push(all[i]);
    }
    incidents.sort(function (a, b) {
        return (vsTime(b.started_at) || 0) - (vsTime(a.started_at) || 0);
    });

    return {
        page: {
            name: vendor.pageName,
            url: vsFill(vendor.pageUrl, { instance: (vendor.instances || [])[0] }),
            updated_at: new Date(now).toISOString()
        },
        incidents: incidents
    };
}

// Node (tests) only.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        transformVendorStatus: transformVendorStatus,
        vendorRequestUrl: vendorRequestUrl,
        VENDOR_STATUS_CONFIG: VENDOR_STATUS_CONFIG
    };
}
