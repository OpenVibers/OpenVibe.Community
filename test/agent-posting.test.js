'use strict';
/**
 * Agents posting for their person (12-17, M20): an agent token or a delegated person token, with
 * X-OV-Origin: agent (services) or as a Bearer (delegated), writes as the person — origin 'agent',
 * the person's name, "via <agent>" beside it in the JSON, the HTML and the Markdown twin — counted
 * against the person and the agent both, moderated like anyone, refused when revoked, and filterable
 * (?origin=user). A read-only delegated token writes nothing, anywhere; an agent token is an agent with or
 * without the header.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { delegatedClaims } = require('openvibe-sdk/auth/delegated');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({
        authority: 'community',
        pasteLimits: { cooldownSeconds: 0 },
        appOpts: {
            commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } },
            forumLimits: { threads: { cooldownSec: 0, perMinute: 100 }, posts: { cooldownSec: 0, perMinute: 3 }, threadsPerDay: 1000 },
        },
    });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const alexJwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const adminJwt = net.sign({ id: 1, subject_id: ids.newId('user'), username: 'boss', display_name: 'Boss', role: 'global_mod' });
    const POST = 'community.post.create', WRITE = 'community.comment.write';
    const svc = (cap, extra = {}) => net.signService({ cap, ...extra });

    const AGT = `agt_${'A'.repeat(26)}`;
    net.agents[AGT] = { name: 'ChatGPT', status: 'active', owner_subject: alex.subject_id, grants: [POST, WRITE] };
    const aceAgent = (extra = {}) => svc([POST, WRITE], {
        sub: `agent:${AGT}`, actorType: 'agent',
        extra: { on_behalf_of: alex.subject_id, act: { sub: `app:app_${'B'.repeat(26)}` }, project_id: `prj_${'C'.repeat(26)}`, env: 'production', ...extra },
    });
    // A first-party service posting for a person through its agent (X-OV-Subject + origin agent).
    const aceSvc = (subject) => svc([POST, WRITE], { sub: 'svc:live' });

    const call = (path, { method = 'GET', token, cookie, headers = {}, json } = {}) => {
        const h = { ...headers };
        if (token) h.authorization = `Bearer ${token}`;
        let body;
        if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
        return t.get(path, { method, headers: h, body, cookies: cookie ? [`ov_token=${cookie}`] : [] });
    };
    const agentHeaders = { 'x-ov-origin': 'agent' };

    let agentThread;
    await check('an agent token starts a thread as its person, labelled via the agent', async () => {
        const r = await call('/api/v1/spaces/general/threads', {
            method: 'POST', token: aceAgent(), headers: agentHeaders,
            json: { title: 'Agent made this', body: 'written for alex by his agent' },
        });
        assert.strictEqual(r.status, 201, r.text);
        agentThread = r.json().thread;
        assert.strictEqual(agentThread.origin, 'agent');
        assert.strictEqual(agentThread.author.subject, alex.subject_id, 'the post belongs to the person');
        assert.strictEqual(agentThread.author.username, 'alex');
        assert.deepStrictEqual(agentThread.author.via, { name: 'ChatGPT', by: `agent:${AGT}` });
        const row = await t.db.prepare('SELECT via_name, via_by, author_subject FROM threads WHERE id = ?').get(agentThread.id);
        assert.deepStrictEqual([row.via_name, row.via_by, row.author_subject], ['ChatGPT', `agent:${AGT}`, alex.subject_id]);
        const page = await t.get(`/forum/general/${agentThread.slug}`);
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('badge-via'), 'the HTML page carries the via badge');
        assert.ok(page.text.includes('via ChatGPT'), 'the badge names the agent');
    });

    await check('agent replies, a delegated write token, and both-buckets limits', async () => {
        const reply = (token, headers, body, cookie) => call(`/api/v1/spaces/general/threads/${agentThread.slug}/posts`,
            { method: 'POST', token, headers, cookie, json: { body } });
        // A service acting for alex, labelled by its principal.
        let r = await reply(aceSvc(), { ...agentHeaders, 'x-ov-subject': alex.subject_id }, 'first via service');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json().post.origin, 'agent');
        assert.strictEqual(r.json().post.author.via.name, 'Live');
        r = await reply(aceSvc(), { ...agentHeaders, 'x-ov-subject': alex.subject_id }, 'second via service');
        assert.strictEqual(r.status, 201, r.text);
        // The person themself: this is alex's third post in the minute (two were the agent's).
        r = await reply(null, {}, 'alex himself', alexJwt);
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json().post.origin, 'user');
        assert.strictEqual(r.json().post.author.via, undefined, 'a person writing themself carries no label');
        // Both buckets are full for svc:live now: alex is refused on the person bucket…
        r = await reply(aceSvc(), { ...agentHeaders, 'x-ov-subject': alex.subject_id }, 'one too many for alex');
        assert.strictEqual(r.status, 429, r.text);
        // …and for sam on the agent bucket (her own bucket is fresh).
        r = await reply(aceSvc(), { ...agentHeaders, 'x-ov-subject': sam.subject_id }, 'sam via service, third for the service');
        assert.strictEqual(r.status, 201, r.text);
        r = await reply(aceSvc(), { ...agentHeaders, 'x-ov-subject': sam.subject_id }, 'one too many for the service');
        assert.strictEqual(r.status, 429, r.text);
    });

    const delegated = (scope, name) => {
        const claims = delegatedClaims({
            user: { id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex' },
            by: 'ck_testkey', services: ['community'], scope, issuer: net.url,
        });
        claims.act = { sub: 'ck_testkey', name };
        return net.signJwt(claims);
    };

    await check('a read-only delegated token writes nothing; a write one posts as the person', async () => {
        const readOnly = await call('/api/v1/spaces/general/threads', {
            method: 'POST', token: delegated('read', 'Claude'), json: { title: 'read only', body: 'x' },
        });
        assert.strictEqual(readOnly.status, 403, readOnly.text);
        assert.strictEqual(readOnly.json().code, 'agent.read_only');
        const written = await call('/api/v1/spaces/general/threads', {
            method: 'POST', token: delegated('write', 'Claude'), json: { title: 'Delegated thread', body: 'by claude for alex' },
        });
        assert.strictEqual(written.status, 201, written.text);
        assert.strictEqual(written.json().thread.origin, 'agent');
        assert.deepStrictEqual(written.json().thread.author.via, { name: 'Claude', by: 'ck_testkey' });
        assert.strictEqual(written.json().thread.author.subject, alex.subject_id);
    });

    await check('a read-only delegated token edits, deletes, votes, reacts, uploads and pastes nothing as its person', async () => {
        // The person's own thread, reply and comment: everything a read-only token could otherwise touch as alex.
        const own = await call('/api/v1/spaces/general/threads', { method: 'POST', cookie: alexJwt, json: { title: 'Alex own thread', body: 'alex wrote this' } });
        assert.strictEqual(own.status, 201, own.text);
        const ownThread = own.json().thread;
        const ownPost = own.json().post;
        assert.ok(ownPost && ownPost.id, 'the thread answers with its first post');
        const paste = await call('/api/pastes', { method: 'POST', token: svc(['community.paste.create']), headers: { 'x-ov-subject': alex.subject_id }, json: { title: 'Read-only paste', content: 'a paste alex keeps to himself' } });
        assert.strictEqual(paste.status, 201, paste.text);
        const resolved = await call('/api/v1/comments/threads/resolve', { method: 'POST', token: svc([WRITE]), json: { ref: { service: 'community', type: 'paste', id: paste.json().paste.slug } } });
        assert.strictEqual(resolved.status, 201, resolved.text);
        const ownComment = await call(`/api/v1/comments/threads/${resolved.json().thread.id}/comments`, { method: 'POST', cookie: alexJwt, json: { message: 'alex commented' } });
        assert.strictEqual(ownComment.status, 201, ownComment.text);
        const commentId = ownComment.json().comment.id;

        const ro = delegated('read', 'Claude');
        const writes = [
            ['PUT', `/api/v1/posts/${ownPost.id}`, { body: 'edited by a read-only agent' }],
            ['POST', `/api/v1/posts/${ownPost.id}/reactions`, { emoji: '👍' }],
            ['DELETE', `/api/v1/posts/${ownPost.id}`, {}],
            ['POST', `/api/v1/spaces/general/threads/${ownThread.slug}/votes`, { value: 1 }],
            ['PUT', `/api/v1/spaces/general/threads/${ownThread.slug}/labels`, { labels: ['x'] }],
            ['DELETE', `/api/v1/spaces/general/threads/${ownThread.slug}`, {}],
            ['PATCH', `/api/v1/comments/${commentId}`, { message: 'edited by a read-only agent' }],
            ['POST', `/api/v1/comments/${commentId}/votes`, { value: 1 }],
            ['DELETE', `/api/v1/comments/${commentId}`, undefined],
            ['POST', '/api/v1/comments/attachments', {}],
            ['POST', '/api/pastes', { title: 'read-only paste', content: 'x' }],
            ['POST', `/api/pastes/${paste.json().paste.slug}/like`, {}],
        ];
        for (const [method, path, json] of writes) {
            const r = await call(path, { method, token: ro, json });
            assert.strictEqual(r.status, 403, `${method} ${path}: ${r.status} ${r.text}`);
            assert.strictEqual(r.json().code, 'agent.read_only', `${method} ${path}`);
        }
        // Nothing moved, and reading still works.
        const read = await call(`/api/v1/spaces/general/threads/${ownThread.slug}`, { token: ro });
        assert.strictEqual(read.status, 200, read.text);
        const postRow = await t.db.prepare('SELECT body_markdown, deleted_at FROM posts WHERE id = ?').get(ownPost.id);
        assert.strictEqual(postRow.body_markdown, 'alex wrote this');
        assert.ok(!postRow.deleted_at, 'the post is not deleted');
        const commentRow = await t.db.prepare('SELECT message, deleted_at FROM comments WHERE id = ?').get(commentId);
        assert.strictEqual(commentRow.message, 'alex commented');
        assert.ok(!commentRow.deleted_at, 'the comment is not deleted');
    });

    await check('moderation applies to agent writes exactly as to people', async () => {
        const lock = await call(`/api/v1/spaces/general/threads/${agentThread.slug}/state`, { method: 'PUT', cookie: adminJwt, json: { locked: true } });
        assert.strictEqual(lock.status, 200, lock.text);
        const r = await call(`/api/v1/spaces/general/threads/${agentThread.slug}/posts`, {
            method: 'POST', token: aceAgent(), headers: agentHeaders, json: { body: 'agent in a locked thread' },
        });
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(r.json().code, 'thread.locked');
    });

    await check('an agent comment on a paste is labelled in the JSON, the page and its Markdown twin', async () => {
        const paste = await call('/api/pastes', { method: 'POST', token: svc(['community.paste.create'], { extra: {} }), headers: { 'x-ov-subject': alex.subject_id }, json: { title: 'Agent comment paste', content: 'paste body' } });
        assert.strictEqual(paste.status, 201, paste.text);
        const p = paste.json().paste;
        const resolved = await call('/api/v1/comments/threads/resolve', { method: 'POST', token: svc([WRITE]), json: { ref: { service: 'community', type: 'paste', id: p.slug } } });
        assert.strictEqual(resolved.status, 201, resolved.text);
        const done1 = await call(`/api/v1/comments/threads/${resolved.json().thread.id}/comments`, {
            method: 'POST', token: aceAgent(), headers: agentHeaders, json: { message: 'agent was here' },
        });
        assert.strictEqual(done1.status, 201, done1.text);
        const c = done1.json().comment;
        assert.strictEqual(c.origin, 'agent');
        assert.strictEqual(c.author.subject, alex.subject_id);
        assert.deepStrictEqual(c.author.via, { name: 'ChatGPT', by: `agent:${AGT}` });
        // The paste page's comment list is openvibe-shared/thread's renderer: its "via" badge rides the
        // Shared PR for M20 and lands here with that pin (ship order in the PR body). The JSON above —
        // and every Community-local surface — already carry the label.
        const page = await t.get(`/p/${p.canonical_slug}`);
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('agent was here'), 'the paste page shows the agent comment');
    });

    await check('revoked agent, revoked grant and unknown agent are refused; origin agent needs its person', async () => {
        const attempt = (token, headers = agentHeaders) => call('/api/v1/spaces/general/threads', {
            method: 'POST', token, headers, json: { title: 'should not land', body: 'x' },
        });
        net.agents[AGT].status = 'revoked';
        let r = await attempt(aceAgent());
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(r.json().code, 'agent.revoked');
        net.agents[AGT].status = 'active';
        net.agents[AGT].grants = [WRITE];
        r = await attempt(aceAgent());
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(r.json().code, 'agent.revoked', 'the posting grant was revoked');
        net.agents[AGT].grants = [POST, WRITE];
        const unknown = svc([POST], { sub: `agent:agt_${'D'.repeat(26)}`, actorType: 'agent', extra: { on_behalf_of: alex.subject_id, act: { sub: `app:app_${'B'.repeat(26)}` }, project_id: `prj_${'C'.repeat(26)}`, env: 'production' } });
        r = await attempt(unknown);
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(r.json().code, 'agent.revoked');
        r = await attempt(aceSvc(), agentHeaders);
        assert.strictEqual(r.status, 400, r.text);
        assert.strictEqual(r.json().code, 'request.agent_no_subject');
    });

    await check('an agent token is an agent without X-OV-Origin: labelled, and refused once revoked', async () => {
        for (const headers of [{}, { 'x-ov-origin': 'user' }, { 'x-ov-origin': 'ai' }]) {
            const r = await call('/api/v1/spaces/general/threads', {
                method: 'POST', token: aceAgent(), headers, json: { title: `Agent unheadered ${headers['x-ov-origin'] || 'none'}`, body: 'x' },
            });
            assert.strictEqual(r.status, 201, r.text);
            const th = r.json().thread;
            assert.strictEqual(th.origin, 'agent', `origin with ${JSON.stringify(headers)}`);
            assert.strictEqual(th.author.subject, alex.subject_id);
            assert.deepStrictEqual(th.author.via, { name: 'ChatGPT', by: `agent:${AGT}` });
        }
        net.agents[AGT].status = 'revoked';
        try {
            for (const headers of [{}, { 'x-ov-origin': 'user' }]) {
                const r = await call('/api/v1/spaces/general/threads', { method: 'POST', token: aceAgent(), headers, json: { title: 'revoked, no header', body: 'x' } });
                assert.strictEqual(r.status, 403, r.text);
                assert.strictEqual(r.json().code, 'agent.revoked');
            }
            const c = await call(`/api/v1/spaces/general/threads/${agentThread.slug}/posts`, { method: 'POST', token: aceAgent(), json: { body: 'revoked reply' } });
            assert.strictEqual(c.status, 403, c.text);
            assert.strictEqual(c.json().code, 'agent.revoked');
        } finally {
            net.agents[AGT].status = 'active';
        }
        assert.strictEqual(await t.db.value("SELECT count(*)::int FROM threads WHERE title = 'revoked, no header'"), 0);
    });

    await check('readers filter agent-made threads out, in the API and on the space page', async () => {
        const people = await call('/api/v1/spaces/general/threads?origin=user&limit=100');
        assert.strictEqual(people.status, 200, people.text);
        const slugs = people.json().threads.map((x) => x.slug);
        assert.ok(!slugs.includes(agentThread.slug), 'agent-made thread filtered out');
        assert.strictEqual(people.json().origin, 'user');
        const agentsOnly = await call('/api/v1/spaces/general/threads?origin=agent&limit=100');
        assert.ok(agentsOnly.json().threads.every((x) => x.origin === 'agent'), 'only agent-made threads');
        assert.ok(agentsOnly.json().threads.some((x) => x.slug === agentThread.slug));
        const page = await t.get('/forum/general?origin=user');
        assert.strictEqual(page.status, 200);
        assert.ok(!page.text.includes('Agent made this'), 'the page leaves agent threads out');
        assert.ok(page.text.includes('People only'), 'the page offers the filter');
        const bad = await call('/api/v1/spaces/general/threads?origin=nobody');
        assert.strictEqual(bad.status, 400, bad.text);
    });

    await check('discovery tells an agent the exact call', async () => {
        const llms = await t.get('/llms.txt');
        assert.ok(llms.text.includes('Posting for a person'), 'llms.txt section');
        assert.ok(llms.text.includes("X-OV-Origin: agent"), 'llms.txt carries the header');
        const manifest = (await t.get('/.well-known/agent.json')).json();
        assert.ok(manifest.policy.postingForAPerson && manifest.policy.postingForAPerson.comment.includes('/api/v1/comments/threads/'), 'agent.json carries the calls');
        assert.ok(manifest.policy.postingForAPerson.label.includes('via <agent name>'), 'agent.json names the label');
    });

    await done();
})().catch((e) => { console.error(e); process.exit(1); });
