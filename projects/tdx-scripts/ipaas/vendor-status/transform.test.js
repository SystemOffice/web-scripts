// Run from the project folder: node --test ipaas/vendor-status/transform.test.js
const test = require('node:test');
const assert = require('node:assert');
const { transformVendorStatus, vendorRequestUrl, VENDOR_STATUS_CONFIG } = require('./transform.js');
const samples = require('./samples.json');

const NOW = '2026-12-03T16:00:00Z';
const byId = (feed) => Object.fromEntries(feed.incidents.map((i) => [i.id, i]));

// Salesforce needs our instance; tests use a fake one.
const sfConfig = JSON.parse(JSON.stringify(VENDOR_STATUS_CONFIG));
sfConfig.vendors.salesforce.instances = ['NA211'];

test('unknown vendor keys are rejected, never fetched', () => {
    assert.throws(() => transformVendorStatus('evil', {}, NOW), /Unknown vendor/);
    assert.throws(() => transformVendorStatus('__proto__', {}, NOW), /Unknown vendor/);
    assert.strictEqual(vendorRequestUrl('https://example.com'), null);
    assert.strictEqual(vendorRequestUrl('constructor'), null);
});

test('upstream URLs are fixed per vendor', () => {
    assert.strictEqual(vendorRequestUrl('google'), 'https://www.google.com/appsstatus/dashboard/incidents.json');
    assert.strictEqual(
        vendorRequestUrl('salesforce', sfConfig),
        'https://api.status.salesforce.com/v1/incidents?instance=NA211&limit=100'
    );
});

test('a body in the wrong format throws (the flow then serves its cache)', () => {
    assert.throws(() => transformVendorStatus('google', { error: 'x' }, NOW));
    assert.throws(() => transformVendorStatus('lastpass', [], NOW));
    assert.throws(() => transformVendorStatus('panopto', {}, NOW));
    assert.throws(() => transformVendorStatus('salesforce', {}, NOW, sfConfig));
});

test('every vendor returns the Statuspage.io shape, newest first', () => {
    const feeds = [
        transformVendorStatus('google', samples.google, NOW),
        transformVendorStatus('lastpass', JSON.stringify(samples.lastpass), NOW),
        transformVendorStatus('panopto', samples.panopto, NOW),
        transformVendorStatus('salesforce', samples.salesforce, NOW, sfConfig),
    ];
    for (const feed of feeds) {
        assert.ok(feed.page.name && /^https:\/\//.test(feed.page.url));
        assert.strictEqual(feed.page.updated_at, '2026-12-03T16:00:00.000Z');
        for (const i of feed.incidents) {
            assert.deepStrictEqual(Object.keys(i).sort(), [
                'components', 'created_at', 'id', 'impact', 'incident_updates', 'name',
                'resolved_at', 'shortlink', 'started_at', 'status', 'updated_at',
            ]);
            assert.ok(['major', 'minor', 'none'].includes(i.impact), i.id);
            assert.ok(/^https:\/\//.test(i.shortlink), i.id);
        }
        const starts = feed.incidents.map((i) => new Date(i.started_at).getTime());
        assert.deepStrictEqual(starts, [...starts].sort((a, b) => b - a));
    }
});

test('google: outage red, disruption blue, information green; 90-day window', () => {
    const g = byId(transformVendorStatus('google', samples.google, NOW));
    assert.strictEqual(g.GOOGLE_OPEN_OUTAGE.impact, 'major');
    assert.strictEqual(g.GOOGLE_RESOLVED_DISRUPTION.impact, 'minor');
    assert.strictEqual(g.GOOGLE_INFO.impact, 'none');
    assert.strictEqual(g.GOOGLE_OLD, undefined);
});

test('google: name, status, links, components and update text', () => {
    const g = byId(transformVendorStatus('google', samples.google, NOW));
    const open = g.GOOGLE_OPEN_OUTAGE;
    assert.strictEqual(open.name, "Users can't send mail in Gmail.");
    assert.strictEqual(open.status, 'service_outage');
    assert.strictEqual(open.resolved_at, null);
    assert.strictEqual(open.shortlink, 'https://www.google.com/appsstatus/dashboard/incidents/GOOGLE_OPEN_OUTAGE');
    assert.deepStrictEqual(open.components, [{ name: 'Gmail' }]);
    assert.strictEqual(open.incident_updates[0].body, "Users can't send mail. Engineers are rolling back a change.");
    const resolved = g.GOOGLE_RESOLVED_DISRUPTION;
    assert.strictEqual(resolved.status, 'resolved');
    assert.strictEqual(resolved.resolved_at, '2026-11-20T12:00:00+00:00');
    assert.deepStrictEqual(resolved.components.map((c) => c.name), ['Google Drive', 'Google Docs']);
});

test('google: takes the name from "Summary" or "Title", with or without a colon', () => {
    const variants = [
        ['**Summary:**\nFirst variant.\n**Description:**\nx', 'First variant.'],
        ['**Summary**\nSecond variant.\n**Description**\nx', 'Second variant.'],
        ['**Title:**\nThird variant.\n**Description:**\nx', 'Third variant.'],
        ['**Title**\nFourth variant.\n**Description**\nx', 'Fourth variant.'],
        ['No headings at all.', 'No headings at all.'],
        ['', 'Gmail service outage'],
    ];
    for (const [desc, expected] of variants) {
        const one = [{ ...samples.google[0], external_desc: desc }];
        assert.strictEqual(transformVendorStatus('google', one, NOW).incidents[0].name, expected);
    }
});

test('google: update text drops headings and labels in every form Google uses', () => {
    const variants = [
        ['**Summary:**\nOne.\n**Description:**\nTwo.', 'One. Two.'],
        ['**Summary:** One.\n**Description:** Two.', 'One. Two.'],
        ['summary\nOne.', 'One.'],
        ['# Incident Report\n## Summary\nOne.\n## Root cause\nTwo.', 'One. Two.'],
        ['Summary of the fix: restart.', 'Summary of the fix: restart.'],
    ];
    for (const [text, expected] of variants) {
        const one = [{ ...samples.google[0], most_recent_update: { when: '2026-12-02T15:00:00+00:00', text, status: 'SERVICE_OUTAGE' } }];
        assert.strictEqual(transformVendorStatus('google', one, NOW).incidents[0].incident_updates[0].body, expected);
    }
});

test('lastpass: passes Statuspage data through, trimmed and made safe', () => {
    const l = byId(transformVendorStatus('lastpass', samples.lastpass, NOW));
    assert.strictEqual(l.LP_OPEN_MAJOR.impact, 'major');
    assert.strictEqual(l.LP_OPEN_MAJOR.shortlink, 'https://status.lastpass.com'); // javascript: link replaced
    assert.strictEqual(l.LP_RESOLVED.incident_updates[0].body, 'This incident has been resolved.');
    assert.strictEqual(l.LP_RESOLVED_NO_DATE.resolved_at, '2026-11-29T09:00:00Z');
    assert.strictEqual(l.LP_OLD, undefined);
    assert.strictEqual('page_id' in l.LP_RESOLVED, false);
});

test('panopto: our region only, latest message decides status and impact', () => {
    const p = byId(transformVendorStatus('panopto', samples.panopto, NOW));
    assert.strictEqual(p.PAN_EU, undefined); // Europe only
    assert.ok(p.PAN_ALL); // no region listed: affects everyone
    assert.strictEqual(p.PAN_NA.status, 'identified');
    assert.strictEqual(p.PAN_NA.impact, 'minor'); // 400 partial disruption
    assert.strictEqual(p.PAN_ALL.impact, 'major'); // 500 disruption
    assert.strictEqual(p.PAN_NA.incident_updates[0].body, 'Fix identified; uploads may still be slow.');
    assert.deepStrictEqual(p.PAN_NA.components, [{ name: 'Processing / Encoding' }]);
});

test('salesforce: our instance only; disruption red, degradation blue', () => {
    const s = byId(transformVendorStatus('salesforce', samples.salesforce, NOW, sfConfig));
    assert.strictEqual(s['103'], undefined); // another org's pod
    assert.strictEqual(s['101'].impact, 'major');
    assert.strictEqual(s['101'].status, 'service_disruption');
    assert.strictEqual(s['101'].name, 'Service disruption: coreService (NA211)');
    assert.strictEqual(s['101'].started_at, '2026-12-02T15:45:00Z');
    assert.strictEqual(s['101'].resolved_at, null);
    assert.strictEqual(s['101'].incident_updates[0].body, 'Engineers are working on a fix.');
    assert.strictEqual(s['101'].shortlink, 'https://status.salesforce.com/incidents/101');
    assert.strictEqual(s['102'].impact, 'minor');
    assert.strictEqual(s['102'].status, 'resolved');
    assert.strictEqual(s['102'].resolved_at, '2026-11-24T15:11:00Z');
    assert.deepStrictEqual(s['102'].components, [{ name: 'coreService' }]);
});

test('page link fills in the Salesforce instance', () => {
    const feed = transformVendorStatus('salesforce', samples.salesforce, NOW, sfConfig);
    assert.strictEqual(feed.page.url, 'https://status.salesforce.com/instances/NA211');
});
