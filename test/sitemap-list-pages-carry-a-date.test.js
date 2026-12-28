'use strict';
// Every page in the sitemap carries a date: a list page carries the date of its newest item, never an empty one (the
// owner, 12-27: a changed page has a new lastmod in the sitemap).
//   node test/sitemap-list-pages-carry-a-date.test.js
process.env.NODE_ENV = 'test';
process.env.BASE_URL = 'https://openvibe.community';
const assert = require('assert');
const source = require('../server/pastes/source');
const discovery = require('../server/discovery');

(async () => {
    const real = source.listPastes;
    source.listPastes = async () => ({ pastes: [{ slug: 'a-paste', public_id: 'AbCdEf12', title: 'A paste', visibility: 'public', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-02T10:00:00Z' }] });
    discovery.useForum({
        recentPublic: async () => [{ slug: 'a-thread', space_slug: 'general', title: 'A thread', created_at: '2026-12-03T10:00:00Z', last_activity_at: '2026-12-04T10:00:00Z' }],
        publicSpaces: async () => [{ slug: 'general', name: 'General', last_activity_at: '2026-12-04T10:00:00Z' }],
    });
    try {
        const rows = await discovery.sitemapRows();
        for (const row of rows) assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(String(row.lastmod)), `${row.loc} carries a date`);
        const at = (loc) => rows.find((r) => r.loc === `https://openvibe.community${loc}`).lastmod;
        assert.strictEqual(at('/'), '2026-12-04T10:00:00.000Z', 'the home page carries the newest thing on it');
        assert.strictEqual(at('/pastes'), '2026-12-02T10:00:00.000Z', 'the paste list carries the newest paste');
        assert.strictEqual(at('/forum'), '2026-12-04T10:00:00.000Z', 'the forum list carries the newest thread activity');
        assert.strictEqual(at('/pulse'), '2026-12-04T10:00:00.000Z', 'the pulse list carries the newest thread activity');
        assert.strictEqual(at('/p/a-paste-AbCdEf12'), '2026-12-02T10:00:00.000Z', 'a paste carries its own last change');
    } finally {
        source.listPastes = real;
        discovery.useForum(null);
    }
    console.log('every page in the sitemap carries a date; a list page carries the date of its newest item');
})().catch((e) => { console.error(e); process.exit(1); });
