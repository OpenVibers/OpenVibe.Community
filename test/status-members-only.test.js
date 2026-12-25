'use strict';
/**
 * A person's profile statuses (GET /api/v1/profiles/:subject/statuses) need no sign-in, so they list
 * only what anyone may read: a status thread gated to the creator's VIP members, at once or later, and
 * every status while the Status space itself is gated, stay out; open statuses stay in.
 */
const http = require('http');
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

/** A stand-in for VIP's evaluate that grants nobody (the owner and moderators pass without asking). */
function startVip() {
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ allow: false, reason: 'not_a_member', rule: null, fallback: true, entitlement: { status: 'inactive', active: false } }));
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

(async () => {
    const vip = await startVip();
    process.env.OV_VIP_INTERNAL_URL = vip.url;
    process.env.OV_VIP_URL = 'https://openvibe.vip';
    const t = await boot({
        authority: 'community',
        appOpts: { forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } },
    });
    const mk = (id, username, role = 'user') => {
        const u = t.network.addUser({ network_user_id: id, username, display_name: username });
        return { ...u, jwt: t.network.sign({ id, subject_id: u.subject_id, username, display_name: username, role }) };
    };
    const cora = mk(61, 'statuscora');
    const stan = mk(62, 'statusstan');
    const boss = mk(63, 'statusboss', 'global_mod');
    const call = (path, { method = 'GET', who, json } = {}) => t.get(path, {
        method, headers: json === undefined ? {} : { 'content-type': 'application/json' },
        body: json === undefined ? undefined : JSON.stringify(json), cookies: who ? [`ov_token=${who.jwt}`] : [] });
    const texts = async (who) => {
        const r = await call(`/api/v1/profiles/${cora.subject_id}/statuses`, { who });
        assert.strictEqual(r.status, 200, r.text);
        return r.json().statuses.map((s) => s.text);
    };
    const start = async (title, body, membersOnly) => {
        const r = await call('/api/v1/spaces/status/threads', { method: 'POST', who: cora, json: { title, body, ...(membersOnly ? { members_only: true } : {}) } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().thread;
    };

    await check('a members-only status is not in the profile list; an open one is', async () => {
        const gated = await start('Status: for members', 'members only status text', true);
        assert.strictEqual(gated.members_only.owner, cora.subject_id);
        await start('Status: hello', 'open status text', false);
        for (const who of [null, stan]) {
            const seen = await texts(who);
            assert.ok(seen.includes('open status text'), JSON.stringify(seen));
            assert.ok(!seen.includes('members only status text'), JSON.stringify(seen));
        }
    });

    await check('a status gated later leaves the list, and comes back when opened again', async () => {
        const later = await start('Status: later', 'gated later text', false);
        assert.ok((await texts(null)).includes('gated later text'));
        const gate = await call(`/api/v1/spaces/status/threads/${later.slug}/members-only`, { method: 'PUT', who: cora, json: { owner: true } });
        assert.strictEqual(gate.status, 200, gate.text);
        assert.ok(!(await texts(null)).includes('gated later text'));
        const open = await call(`/api/v1/spaces/status/threads/${later.slug}/members-only`, { method: 'PUT', who: cora, json: { owner: null } });
        assert.strictEqual(open.status, 200, open.text);
        assert.ok((await texts(null)).includes('gated later text'));
    });

    await check('while the Status space itself is gated, the profile list is empty', async () => {
        const gate = await call('/api/v1/spaces/status/members-only', { method: 'PUT', who: boss, json: { owner: cora.subject_id } });
        assert.strictEqual(gate.status, 200, gate.text);
        assert.deepStrictEqual(await texts(null), []);
        const open = await call('/api/v1/spaces/status/members-only', { method: 'PUT', who: boss, json: { owner: null } });
        assert.strictEqual(open.status, 200, open.text);
        assert.ok((await texts(null)).includes('open status text'));
    });

    await t.close();
    await vip.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
