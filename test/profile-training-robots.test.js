'use strict';
// The profile's public status response markup/headers, through its real
// router with a local fixed result and a stand-in training reader. No app
// boot, user account, stored data or external requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { createProfileStatusApi } = require('../server/status/api');

const subject = 'usr_fixture';
const rows = [{ id: 'fixture_status', slug: 'fixture-status', created_at: '2027-01-01T10:00:00Z', post_id: 'fixture_post', text: 'A fictional status' }];
const reader = (use) => ({
    async filter(people) { assert.deepEqual(people, [subject]); return use ? people : []; },
    known() { return { useForTraining: use }; },
});

async function response(aiTraining, existing = '') {
    const app = express();
    const pass = (_req, _res, next) => next();
    app.use('/api/v1/profiles', (_req, res, next) => { if (existing) res.set('X-Robots-Tag', existing); next(); },
        createProfileStatusApi({
            db: { prepare() { return { async all() { return rows; } }; } },
            baseUrl: 'https://fixture.invalid', viewers: { middleware: () => pass }, limits: { reads: () => pass }, aiTraining,
        }));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/profiles/' + subject + '/statuses');
        assert.equal(res.status, 200);
        return { robots: res.headers.get('x-robots-tag') || '', body: await res.json() };
    } finally { await new Promise(resolve => server.close(resolve)); }
}

(async () => {
    const optedOut = await response(reader(false), 'noindex, nofollow');
    assert.deepEqual(optedOut.robots.split(/,\s*/).sort(), ['noai', 'nofollow', 'noimageai', 'noindex'], 'opt-out appends both training signals and retains existing robots values');
    const expected = { statuses: [{ ...rows[0], link: null, url: 'https://fixture.invalid/forum/status/fixture-status' }] };
    assert.deepEqual(optedOut.body, expected, 'the normal response body is unchanged');
    for (const [name, choice] of [['allowed', reader(true)], ['reader disabled', null]]) {
        const normal = await response(choice, 'noindex, nofollow');
        assert.equal(normal.robots, 'noindex, nofollow', name + ': no new signal');
        assert.deepEqual(normal.body, expected);
    }
    const unavailable = await response({ async filter() { throw new Error('fixture reader unavailable'); } });
    assert.deepEqual(unavailable.robots.split(/,\s*/).sort(), ['noai', 'noimageai'], 'unknown preference uses the existing conservative signal');
    assert.deepEqual(unavailable.body, expected);
    const appSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'app.js'), 'utf8');
    assert.match(appSource, /createProfileStatusApi\(\{[^}]*\baiTraining\b[^}]*\}\)/, 'the real app passes its existing training reader');
    console.log('profile-training-robots: opt-out, existing signals, allowed, disabled and unavailable controls passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
