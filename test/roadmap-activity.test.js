'use strict';
/**
 * The roadmap's latest step (server/forum/roadmap-activity.js; 12-12, the owner: the roadmap "never gets updated"):
 * an item names its sites, and the newest real change they shipped is its latest step: pin bumps left out, the PR
 * number dropped, the newest across the sites, cached per site, and a site that does not answer changes nothing.
 *
 *   node test/roadmap-activity.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const act = require('../server/forum/roadmap-activity');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-roadmap-'));
    const file = path.join(dir, 'public.json');
    fs.writeFileSync(file, JSON.stringify({ items: [
        { key: 'locker', status: 'in_progress', title: 'Locker', summary: 'x', services: ['locker', 'network'] },
        { key: 'quiet', status: 'planned', title: 'Quiet', summary: 'x', services: ['nothing'] },
        { key: 'bad', status: 'planned', title: 'Bad', summary: 'x', services: ['../etc', 'ok-site'] },
    ] }));
    const calls = [];
    const feeds = {
        locker: [
            { service: 'locker', subject: 'openvibe-shared v4.406.0 (was v4.405.0) (#197)', deployed_at: '2026-12-11T23:00:00Z' },
            { service: 'locker', subject: 'Vault: import from Bitwarden (#190)', plain: 'Vault: import from Bitwarden (#190)', deployed_at: '2026-12-10T10:00:00Z', url: 'https://github.com/x/pull/190' },
        ],
        network: [{ service: 'network', subject: 'Setup: Locker keys on YubiKeys (#1300)', deployed_at: '2026-12-11T08:00:00Z' }],
    };
    const fetchImpl = async (url) => {
        calls.push(url);
        const svc = new URL(url).searchParams.get('service');
        if (svc === 'nothing') throw new Error('down');
        return { ok: true, json: async () => ({ entries: feeds[svc] || [] }) };
    };
    act._reset();
    const now = Date.parse('2026-12-12T00:00:00Z');
    const l = await act.latestFor('locker', { base: 'http://network.test', fetchImpl, now, file });
    assert.deepStrictEqual(l, { at: '2026-12-11T08:00:00.000Z', text: 'Setup: Locker keys on YubiKeys', service: 'network', url: null }, 'the newest real change across its sites, no pin bump, no PR number');
    assert.ok(calls.every((u) => u.startsWith('http://network.test/api/v1/changelog?service=')), 'read from the Network it is given');
    const before = calls.length;
    await act.latestFor('locker', { base: 'http://network.test', fetchImpl, now: now + 60000, file });
    assert.strictEqual(calls.length, before, 'cached per site for ten minutes');
    assert.strictEqual(await act.latestFor('quiet', { base: 'http://network.test', fetchImpl, now, file }), null, 'a site that does not answer: nothing');
    assert.deepStrictEqual(act.servicesOf('bad', { file }), ['ok-site'], 'only site ids reach the URL');
    assert.strictEqual(await act.latestFor('locker', { base: 'http://network.test', fetchImpl: null, now, file }), null, 'no fetch (tests): no outside call');

    const rows = await act.withActivity([
        { external_key: 'quiet', status: 'planned', last_activity_at: '2026-10-20 10:00:00' },
        { external_key: 'locker', status: 'in_progress', last_activity_at: '2026-10-22 10:00:00' },
        { external_key: null, status: 'in_progress', last_activity_at: '2026-12-01 10:00:00' },
    ], { base: 'http://network.test', fetchImpl, now, file });
    assert.deepStrictEqual(rows.map((r) => [r.external_key, r.latest && r.latest.text]), [
        ['locker', 'Setup: Locker keys on YubiKeys'], [null, null], ['quiet', null],
    ], 'being built first, by their newest step');

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('roadmap activity: newest real change per item, cached per site, built items first');
})().catch((e) => { console.error(e); process.exit(1); });
