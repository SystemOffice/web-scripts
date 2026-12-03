// Generates the vendor-status flow's steps from transform.js, so the deployed
// scripts are exactly the tested reference code.
//   node ipaas/vendor-status/build-flow.js <cachePIds.json> > flow-snippet.js
// cachePIds.json: { "google": "<Shared Data PId>", "lastpass": "...", ... }
const fs = require('fs');
const path = require('path');
const { VENDOR_STATUS_CONFIG, vendorRequestUrl } = require('./transform.js');

const cachePIds = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const vendors = Object.keys(VENDOR_STATUS_CONFIG.vendors);
for (const v of vendors) if (!cachePIds[v]) throw new Error('No Shared Data PId for ' + v);

// transform.js without its header comment and the Node-only export block.
const transformSrc =
    '// Generated from web-scripts-dev projects/tdx-scripts-wip/ipaas/vendor-status/transform.js\n' +
    '// by build-flow.js. Edit transform.js (and its tests), not this step.\n' +
    fs
        .readFileSync(path.join(__dirname, 'transform.js'), 'utf8')
        .replace(/^\/\*\*[\s\S]*?\*\/\s*/, '')
        .replace(/\/\/ Node \(tests\) only\.[\s\S]*$/, '');

let nextId = 100;
const ds = (id) => `$ds$${id}`;
const script = (code) => ({ type: 'Script', name: 'script', script: code, returnVariable: 'result' });
const value = (name, expression) => ({ type: 'Value', name, attributes: { dataType: 'String' }, expression });
const dataValue = (name, expression, description) => {
    const id = nextId++;
    return { id, stepType: 'Data', datasetName: name, isNotPersisted: true, datasetId: ds(id), outputDataModel: value(name, expression), description };
};
const ifStep = (description, conditionScript, conditionDescription, steps) => ({
    id: nextId++,
    stepType: 'If',
    description,
    steps: [{ id: nextId++, stepType: 'Condition', expression: script(conditionScript), description: conditionDescription, steps }],
});
const stop = (name, returnExpression, status, description) => {
    const id = nextId++;
    return { id, stepType: 'Stop', datasetName: name, returnExpression, userStatusExpression: { type: 'NumericLiteral', value: status }, datasetId: ds(id), description };
};

const s = (v) => String.raw`String(${v} == null ? '' : ${v})`;

// --- requested vendor and its fixed upstream URL -------------------------
const vendor = dataValue(
    'vendor',
    { type: 'Function', name: 'getQueryParam', parameterValues: [{ type: 'StringLiteral', value: 'vendor' }] },
    'Read ?vendor='
);
const urls = {};
for (const v of vendors) urls[v] = vendorRequestUrl(v);
const upstreamUrl = dataValue(
    'upstreamUrl',
    script(
        `var urls = ${JSON.stringify(urls)};\n` +
        `var key = ${s('vendor')}.toLowerCase();\n` +
        `var result = Object.prototype.hasOwnProperty.call(urls, key) ? urls[key] : '';`
    ),
    'Allowlisted upstream URL for the vendor, or empty'
);
const unknownVendor = ifStep(
    'Reject unknown vendors',
    `var result = ${s('upstreamUrl')} === '';`,
    'When vendor is not allowlisted',
    [stop('Unknown vendor', { type: 'StringLiteral', value: '{"error":"Unknown vendor"}' }, 400, 'Return unknown vendor error')]
);

// --- one Shared Data property per vendor ---------------------------------
const caches = {};
const cacheSteps = vendors.map((v) => {
    const id = nextId++;
    const name = `VendorStatusCache_${v}`;
    caches[v] = { id, name };
    return {
        id, stepType: 'Data', datasetName: name, persistedScope: 'App', appValueDefPId: cachePIds[v],
        isPersisted: true, isPersistedAppValue: true, useAppValueDefinition: true, datasetId: ds(id),
        outputDataModel: { type: 'Value', name }, description: `Load ${v} cache`,
    };
});
const cacheText = dataValue(
    'cacheText',
    script(
        `var key = ${s('vendor')}.toLowerCase();\nvar result = '';\n` +
        vendors.map((v) => `if (key === '${v}') result = ${s(caches[v].name)};`).join('\n')
    ),
    "The requested vendor's cached feed (JSON text)"
);
const cacheAgeMinutes = dataValue(
    'cacheAgeMinutes',
    script(
        `var result = '999999';\nvar text = ${s('cacheText')};\n` +
        `if (text.replace(/^\\s+|\\s+$/g, '') !== '') {\n  try {\n    var cache = JSON.parse(text);\n` +
        `    var at = cache && cache.page ? cache.page.updated_at : null;\n` +
        `    if (at) result = String(Math.floor((new Date().getTime() - new Date(at).getTime()) / 60000));\n` +
        `  } catch (e) { result = '999999'; }\n}`
    ),
    'Minutes since the cached feed was fetched (999999 if none)'
);

// --- result group (Statuspage.io shape) ---------------------------------
const str = (name) => ({ type: 'Value', name, attributes: { dataType: 'String' } });
const feedId = nextId++;
const feed = {
    id: feedId, stepType: 'Data', datasetName: 'feed', isNotPersisted: true, datasetId: ds(feedId),
    outputDataModel: {
        type: 'Group', name: 'feed',
        items: [
            { type: 'Group', name: 'page', items: [str('name'), str('url'), str('updated_at')] },
            {
                type: 'Table', name: 'incidents',
                items: [
                    str('id'), str('name'), str('status'), str('impact'), str('created_at'), str('started_at'),
                    str('updated_at'), str('resolved_at'), str('shortlink'),
                    { type: 'Table', name: 'components', items: [str('name')] },
                    { type: 'Table', name: 'incident_updates', items: [str('body'), str('status'), str('created_at')] },
                ],
            },
        ],
    },
    description: 'Statuspage.io-shaped result',
};
const setFeedFrom = (sourceId, description) => ({
    id: nextId++, stepType: 'SetFromJson', expression: { type: 'Identifier', value: ds(sourceId) },
    variableName: { type: 'Identifier', value: ds(feedId) }, description,
});
const returnFeed = (name, description) => stop(name, { type: 'Identifier', value: ds(feedId) }, 200, description);

const fresh = ifStep(
    'Check fresh cache',
    `var result = parseInt(${s('cacheAgeMinutes')}, 10) < 5;`,
    'When cache is under 5 minutes old',
    [setFeedFrom(cacheText.id, 'Parse cached JSON'), returnFeed('ReturnCachedResult', 'Return cached feed')]
);

// --- fetch, reshape, save --------------------------------------------------
const transformed = dataValue(
    'transformed',
    script(
        transformSrc +
        `\nvar result = '';\ntry {\n  result = JSON.stringify(transformVendorStatus(${s('vendor')}.toLowerCase(), ${s('upstreamBody')}));\n} catch (e) {\n  result = '';\n}`
    ),
    'Reshape the vendor response (transform.js); empty if it is not the expected format'
);
const saveCache = vendors.map((v) =>
    ifStep(`Save ${v} cache`, `var result = ${s('vendor')}.toLowerCase() === '${v}';`, `When vendor is ${v}`, [{
        id: nextId++, stepType: 'ChangeItem',
        changeData: { type: 'Value', name: caches[v].name, attributes: { dataType: 'String' }, expression: { type: 'Identifier', value: ds(transformed.id) } },
        usesHiddenDataset: true, variableName: { type: 'Identifier', value: ds(caches[v].id) }, description: `Save ${v} feed cache`,
    }])
);
const onSuccess = [
    transformed,
    ifStep('Check reshape worked', `var result = ${s('transformed')} !== '';`, 'When the response was the expected format', [
        setFeedFrom(transformed.id, 'Parse reshaped feed'),
        ...saveCache,
        returnFeed('ReturnFreshResult', 'Return fresh feed'),
    ]),
];

// --- fallback ------------------------------------------------------------
const fallback = [
    ifStep('Check usable cache', `var result = parseInt(${s('cacheAgeMinutes')}, 10) < 60;`, 'When cache is under 60 minutes old', [
        setFeedFrom(cacheText.id, 'Parse cached JSON'),
        returnFeed('ReturnCachedResult', 'Return cached feed'),
    ]),
    stop('Vendor status unavailable', { type: 'StringLiteral', value: '{"error":"Vendor status is unavailable"}' }, 502, 'Return unavailable error'),
];

const steps = {
    before: [vendor, upstreamUrl, unknownVendor, ...cacheSteps, cacheText, cacheAgeMinutes, feed, fresh],
    connector: { upstreamUrlId: upstreamUrl.id, onSuccess },
    after: fallback,
};

// Output: a snippet to run in the browser console while the flow's
// Edit/Import Flow dialog is open. It keeps the dialog's FlowInfo, End and
// HTTP connector steps (add one "connect to" HTTP GET step with response type
// Text first) and replaces everything else, then you click Import.
process.stdout.write(`const gen = ${JSON.stringify(steps)};
const ed = [...document.querySelectorAll('.ace_editor')].map((e) => ace.edit(e)).find((e) => e.getValue().includes('TdxIpaasVersion'));
const f = JSON.parse(ed.getValue());
const start = f.Item.FlowStep.steps[0];
const fi = start.steps.find((s) => s.id === -4);
const conn = start.steps.find((s) => s.stepType === 'Connector');
const end = start.steps.find((s) => s.stepType === 'End');
if (!conn || conn.connectorName !== 'HTTP' || conn.configuration.httpResponseDataType !== 'Text') throw new Error('Add an HTTP GET step with response type Text first');
conn.datasetName = 'upstreamBody';
conn.description = 'HTTP GET the vendor feed (allowlisted URL)';
const im = JSON.parse(conn.configuration.inputModel);
im.items.find((i) => i.name === 'Url').expression = { type: 'Identifier', value: '$ds$' + gen.connector.upstreamUrlId };
conn.configuration.inputModel = JSON.stringify(im);
conn.steps[0].steps = gen.connector.onSuccess;
conn.steps[0].description = 'Run on success';
conn.steps[1].steps = [];
conn.steps[1].description = 'Run on error (falls through to the cache fallback)';
start.steps = [fi, ...gen.before, conn, ...gen.after, end];
f.Item.Options = { allowHookTrigger: true, apiMethodType: 1, corsOrigins: 'https://help.vccs.edu,https://systemoffice.github.io' };
ed.setValue(JSON.stringify(f, null, 2), -1);
'Definition replaced: click Import';
`);
