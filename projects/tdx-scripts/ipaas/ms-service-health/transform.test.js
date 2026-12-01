// Run from the project folder: node --test ipaas/ms-service-health/transform.test.js
const test = require('node:test');
const assert = require('node:assert');
const { transformServiceHealth, MS_SERVICE_HEALTH_CONFIG } = require('./transform.js');
const sample = require('./sample-graph-response.json');

const NOW = '2026-11-30T16:00:00Z';
const feed = transformServiceHealth(sample, NOW);
const byId = Object.fromEntries(feed.incidents.map((i) => [i.id, i]));

test('returns a Statuspage.io-shaped feed', () => {
    assert.ok(Array.isArray(feed.incidents));
    assert.strictEqual(feed.page.url, 'https://status.cloud.microsoft');
});

test('drops services outside the allowlist', () => {
    assert.strictEqual(byId.PB100001, undefined); // Power BI
});

test('drops non-Microsoft origins', () => {
    assert.strictEqual(byId.EX100002, undefined); // origin: customer
});

test('drops false positives', () => {
    assert.strictEqual(byId.TM100003, undefined);
});

test('drops resolved issues older than 90 days, keeps old unresolved ones', () => {
    assert.strictEqual(byId.SP100004, undefined); // resolved in July
    assert.ok(byId.OD100005); // started in July, still open, updated Nov 28
});

test('drops open issues not updated in 14 days', () => {
    assert.strictEqual(byId.MO100012, undefined); // open since July, last update Aug 6
});

test('incidents are disruptions (major, red); advisories are notices (minor, blue)', () => {
    assert.strictEqual(byId.EX100006.impact, 'major'); // incident
    assert.strictEqual(byId.TM100011.impact, 'minor'); // advisory
});

test('publishes incidents and advisories, nothing else', () => {
    assert.ok(byId.TM100011); // advisory
    assert.ok(byId.EX100006); // incident
});

test('drops admin-only issues, keeps ones that also affect users', () => {
    assert.strictEqual(byId.MO100009, undefined); // "Admins may see delays..."
    assert.ok(byId.MO100010); // "Admins and users may be unable..."
});

test('admin-only filter can be turned off', () => {
    const cfg = Object.assign({}, MS_SERVICE_HEALTH_CONFIG, { dropAdminOnly: false });
    const ids = transformServiceHealth(sample, NOW, cfg).incidents.map((i) => i.id);
    assert.ok(ids.includes('MO100009'));
});

test('maps status: open keeps Microsoft wording, resolved uses Statuspage words', () => {
    assert.strictEqual(byId.EX100006.status, 'service_degradation');
    assert.strictEqual(byId.EX100006.resolved_at, null);
    assert.strictEqual(byId.TM100007.status, 'resolved');
    assert.strictEqual(byId.TM100007.resolved_at, '2026-11-20T15:30:00Z');
    assert.strictEqual(byId.ID100008.status, 'postmortem');
});

test('never leaks posts, details, feature or impactDescription', () => {
    const json = JSON.stringify(feed);
    ['posts', 'details', 'feature', 'impactDescription', 'Internal note', 'NotifyInApp'].forEach((k) => {
        assert.ok(!json.includes(k), `found ${k}`);
    });
});

test('sorts newest first and tags each incident with its service', () => {
    const starts = feed.incidents.map((i) => Date.parse(i.started_at));
    assert.deepStrictEqual(starts, [...starts].sort((a, b) => b - a));
    assert.strictEqual(byId.EX100006.components[0].name, 'Exchange Online');
});

test('accepts a JSON string or a bare value array', () => {
    assert.deepStrictEqual(transformServiceHealth(JSON.stringify(sample), NOW), feed);
    assert.deepStrictEqual(transformServiceHealth(sample.value, NOW), feed);
});

test('rejects a body with no issues array', () => {
    assert.throws(() => transformServiceHealth({ error: { code: 'Forbidden' } }, NOW));
});

test('service matching ignores case', () => {
    const cfg = Object.assign({}, MS_SERVICE_HEALTH_CONFIG, { allowedServices: ['exchange online'] });
    const ids = transformServiceHealth(sample, NOW, cfg).incidents.map((i) => i.id);
    assert.deepStrictEqual(ids, ['EX100006']);
});
