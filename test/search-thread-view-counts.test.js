'use strict';
// The Search document and the visible /search card agree on an ordinary thread's count place.
// All data is invented; no service boot, operational view client, database or remote calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const contracts = require('openvibe-contracts');
const { createSearchDocuments } = require('../server/search/documents');
const { searchPage } = require('../server/render/search');
const { threadCounted } = require('../server/render/view-attrs');
const { publicSearchThreads } = require('../server/forum/store');
const source = fs.readFileSync(path.join(__dirname, '../server/app.js'), 'utf8');
const row = { id: 18, space_slug: 'general', space_name: 'General', space_visibility: 'public',
    slug: 'sample', title: 'Sample thread', created_at: '2026-12-01 00:00:00', reply_count: 3, score: 4 };
const errors = [];
function check(name, fn) {
    return Promise.resolve().then(fn).then(() => console.log(`PASS ${name}`), (e) => {
        errors.push(name); console.error(`FAIL ${name}: ${e.message}`);
    });
}
function docOf(labels) {
    const t = { ...row, content_labels: labels };
    const db = { prepare(sql) {
        if (sql.includes('FROM threads t JOIN spaces')) return { get: async () => t };
        if (sql.includes('FROM posts')) return { all: async () => [{ body_markdown: 'An invented topic.', is_opening: true }] };
        throw new Error('Unexpected local fixture read');
    } };
    return createSearchDocuments({ db, fetchImpl: async () => { throw new Error('No external calls'); } }).threadDocument(row.id);
}
function rendered(doc, eligible = new Set(['18'])) {
    const html = searchPage({ q: 'sample', results: [doc], publicThreads: eligible, publicSlugs: new Set(['sample-paste']) });
    return html.match(/<li class="search-hit"[\s\S]*?<\/li>/)[0];
}
function marker(hit, kind, id) {
    assert.ok(hit.includes(`data-ov-view="community:${kind}:${id}"`), 'the card carries its own ref');
    assert.ok(hit.includes('<span class="cm-view-count" data-ov-view-count></span>'), 'unknown count is a place, not a number');
    assert.ok(!hit.includes('data-ov-views='), 'no invented count');
}
function noMarker(hit) { assert.ok(!hit.includes('data-ov-view') && !hit.includes('data-ov-view-count')); }
(async () => {
    for (const [name, labels, expected] of [
        ['ordinary', { labels: [], suggested: [] }, false],
        ['18+ label', { labels: ['18+'] }, true],
        ['nudity label', JSON.stringify({ labels: ['nudity'] }), true],
        ['unrelated label', { labels: ['language'] }, false],
        ['suggestion only', { labels: [], suggested: ['18+'] }, false],
        ['legacy no labels', null, false],
        ['both labels', { labels: ['18+', 'nudity', '18+'] }, true],
    ]) await check(name + ' document and count projection', async () => {
        const doc = await docOf(labels);
        const valid = contracts.validate('search.index-document@1', { ...doc, revision: 1 });
        assert.ok(valid.valid, JSON.stringify(valid.errors));
        assert.equal(doc.facets.adults_only, expected);
        assert.equal(threadCounted({ content_labels: labels }, { visibility: 'public' }), !expected);
        const hit = rendered(doc);
        if (expected) noMarker(hit); else marker(hit, 'thread', 18);
        assert.ok(hit.includes('href="/forum/general/sample"'));
    });
    await check('ordinary hit keeps its ref even while its count is unknown', async () => {
        const doc = await docOf({ labels: [] });
        marker(rendered(doc), 'thread', 18);
        noMarker(rendered(doc, new Set()));
    });
    await check('old missing and unknown flags leave the count place absent', async () => {
        const doc = await docOf({ labels: [] });
        for (const flag of [undefined, null, 'false', true, 0]) noMarker(rendered({ ...doc, facets: { ...doc.facets, adults_only: flag } }));
    });
    await check('ordinary paste result stays as before', () => {
        marker(rendered({ type: 'paste', id: 'sample-paste', canonical_url: 'https://openvibe.community/p/sample-paste', title: 'Example paste', facets: {} }), 'paste', 'sample-paste');
    });
    await check('the current metadata read gives distinct ordinary cards their own ref only', async () => {
        const ids = [];
        const rows = [ { id: 18, content_labels: { labels: [] } }, { id: 19, content_labels: { labels: ['18+'] } },
            { id: 20, content_labels: { labels: ['language'], suggested: ['nudity'] } } ];
        const db = { prepare() { return { all: async (...args) => { ids.push(...args); return rows; } }; } };
        const eligible = await publicSearchThreads(db, ['18', '19', '20', '18', '21']);
        assert.deepEqual(ids, ['18', '19', '20', '21']);
        assert.deepEqual([...eligible], ['18', '20']);
        const doc = await docOf({ labels: [] });
        marker(rendered(doc, eligible), 'thread', 18);
        marker(rendered({ ...doc, id: '20' }, eligible), 'thread', 20);
        noMarker(rendered({ ...doc, id: '19' }, eligible));
        noMarker(rendered({ ...doc, id: '21' }, eligible));
    });
    await check('the /search route passes the current eligibility alongside the search hits', () => {
        assert.ok(source.includes('searchPage({ q, type, results: out.results, nextCursor: out.next_cursor, publicSlugs, publicThreads })'));
    });
    if (errors.length) process.exitCode = 1;
    console.log(`${12 - errors.length}/12 cases passed`);
})();
