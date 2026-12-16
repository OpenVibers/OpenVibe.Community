'use strict';
/**
 * /api/v1/comments — typed comment threads: resolve (idempotent, allowlist, services, labels,
 * Community refs), pagination and one-level nesting, anonymous comments under the shared
 * anonymous-write budget, per-person limits, votes, deletes, visibility (lock/hide), service
 * capabilities (delegated to openvibe-contracts), CORS.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { checkCapability } = require('../server/identity/capabilities');

(async () => {
    const t = await boot({ authority: 'community', pasteLimits: { cooldownSeconds: 0 }, appOpts: { commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const alexJwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const samJwt = net.sign({ id: 9, subject_id: sam.subject_id, username: 'sam', display_name: 'Sam', role: 'user' });
    const adminJwt = net.sign({ id: 1, subject_id: ids.newId('user'), username: 'boss', display_name: 'Boss', role: 'admin' });
    const svc = (cap, extra = {}) => net.signService({ cap, ...extra });
    const WRITE = 'community.comment.write', MOD = 'community.comment.moderate';

    const call0 = (path, { method = 'GET', token, cookie, headers = {}, json, ip } = {}) => {
        const h = { ...headers };
        if (token) h.authorization = `Bearer ${token}`;
        if (ip) h['x-forwarded-for'] = ip;
        let body;
        if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
        return t.get(path, { method, headers: h, body, cookies: cookie ? [`ov_token=${cookie}`] : [] });
    };
    const call = call0;
    const resolve = (ref, who = {}) => call('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref }, ...who });
    const post = (id, json, who = {}) => call(`/api/v1/comments/threads/${id}/comments`, { method: 'POST', json, ...who });

    let vod;   // a browser-opened thread (a Live stream); Live VODs and clips have their own checks below

    await check('capabilities: proposed ids match locally (exact or prefix.*); known ids go through the library', () => {
        assert.strictEqual(checkCapability({ cap: [WRITE] }, WRITE).allowed, true);
        assert.strictEqual(checkCapability({ cap: ['community.comment.*'] }, MOD).allowed, true);
        assert.strictEqual(checkCapability({ cap: ['community.*'] }, 'community.pulse.write').allowed, true);
        assert.deepStrictEqual(checkCapability({ cap: ['community.paste.write'] }, WRITE), { allowed: false, code: 'capability.denied', reason: `${WRITE} not granted` });
        assert.strictEqual(checkCapability({ cap: ['community.comment.writer'] }, WRITE).allowed, false, 'no partial-word matches');
        assert.strictEqual(checkCapability({ cap: ['x.y'] }, 'community.nothing.here').code, 'capability.unknown', 'ids nobody proposed stay unknown');
        assert.strictEqual(checkCapability({ cap: ['community.paste.create'] }, 'community.paste.create').allowed, true);
    });

    await check('resolve: get-or-create, idempotent (201 then 200, same id), unique per service+type+id', async () => {
        const ref = { service: 'live', type: 'stream', id: '123' };
        const a = await resolve(ref, { cookie: alexJwt });
        assert.strictEqual(a.status, 201, a.text);
        assert.strictEqual(a.json().created, true);
        vod = a.json().thread;
        assert.deepStrictEqual(vod.ref, ref);
        assert.strictEqual(vod.visibility, 'public');
        assert.strictEqual(vod.comment_count, 0);
        const b = await resolve(ref);
        assert.strictEqual(b.status, 200);
        assert.strictEqual(b.json().thread.id, vod.id);
        assert.strictEqual(b.json().created, false);
        const other = await resolve({ service: 'live', type: 'channel', id: '123' });
        assert.notStrictEqual(other.json().thread.id, vod.id);
        assert.strictEqual((await t.db.prepare("SELECT COUNT(*) AS c FROM comment_threads WHERE ref_service = 'live' AND ref_type = 'stream' AND ref_id = '123'").get()).c, 1);
    });

    await check('resolve: browsers only for allowlisted types; services with comment.write for any; labels only from services', async () => {
        const denied = await resolve({ service: 'games', type: 'map', id: '1' }, { cookie: alexJwt });
        assert.strictEqual(denied.status, 403);
        assert.strictEqual(denied.json().code, 'ref.type_not_allowed');
        assert.match(denied.headers.get('content-type'), /application\/problem\+json/);
        const wrongType = await resolve({ service: 'live', type: 'user', id: '1' });
        assert.strictEqual(wrongType.status, 403);
        const invalid = await resolve({ service: 'live', type: 'vod' });
        assert.strictEqual(invalid.status, 400);
        assert.strictEqual(invalid.json().code, 'ref.invalid');
        const extra = await resolve({ service: 'live', type: 'vod', id: '1', evil: true });
        assert.strictEqual(extra.status, 400, 'EntityRef allows no extra fields');
        const game = await resolve({ service: 'games', type: 'map', id: '1', label: 'Map One' }, { token: svc([WRITE]) });
        assert.strictEqual(game.status, 201, game.text);
        assert.strictEqual(game.json().thread.ref.label, 'Map One');
        const noCap = await resolve({ service: 'games', type: 'map', id: '2' }, { token: svc(['community.paste.write']) });
        assert.strictEqual(noCap.status, 403);
        assert.strictEqual(noCap.json().code, 'capability.denied');
        const prefix = await resolve({ service: 'games', type: 'map', id: '3' }, { token: svc(['community.*']) });
        assert.strictEqual(prefix.status, 201, 'a community.* grant covers the proposed ids');
        const browserLabel = await resolve({ service: 'wiki', type: 'page', id: 'Home', label: 'I say so' }, { cookie: alexJwt });
        assert.strictEqual(browserLabel.json().thread.ref.label, undefined);
    });

    await check('resolve: Community refs must exist — pastes (not private) and posts in public spaces', async () => {
        const pub = (await t.app.locals.pastes.createText({ kind: 'user', subject: alex.subject_id, origin: 'user' }, { content: 'hello', visibility: 'public' })).slug;
        const priv = (await t.app.locals.pastes.createText({ kind: 'user', subject: alex.subject_id, origin: 'user' }, { content: 'secret', visibility: 'private' })).slug;
        assert.strictEqual((await resolve({ service: 'community', type: 'paste', id: pub })).status, 201);
        assert.strictEqual((await resolve({ service: 'community', type: 'paste', id: priv })).status, 404);
        assert.strictEqual((await resolve({ service: 'community', type: 'paste', id: 'no-such-paste-1' })).status, 404);
        const { post: op } = await t.app.locals.forum.createThread({ kind: 'user', subject: alex.subject_id, origin: 'user' }, 'general', { title: 'A thread', body: 'first' });
        assert.strictEqual((await resolve({ service: 'community', type: 'post', id: String(op.id) })).status, 201);
        assert.strictEqual((await resolve({ service: 'community', type: 'post', id: '999999' })).status, 404);
    });

    await check('comment: signed-in author from the JWT (body identity ignored), projection names, count kept', async () => {
        const r = await post(vod.id, { message: '  first!  ', author_subject: sam.subject_id, user_id: 9 }, { cookie: alexJwt });
        assert.strictEqual(r.status, 201, r.text);
        const c = r.json().comment;
        assert.strictEqual(c.message, 'first!');
        assert.strictEqual(c.author.subject, alex.subject_id);
        assert.strictEqual(c.author.username, 'alex');
        assert.strictEqual(c.display_name, 'Alex');
        assert.strictEqual(c.anon_name, null);
        assert.strictEqual(c.origin, 'user');
        assert.strictEqual(c.can_delete, true);
        assert.strictEqual((await t.db.prepare('SELECT comment_count FROM comment_threads WHERE access_id = ?').get(vod.id)).comment_count, 1);
        assert.strictEqual((await post(vod.id, { message: '   ' }, { cookie: alexJwt })).status, 400);
        assert.strictEqual((await post(vod.id, { message: 'x'.repeat(5001) }, { cookie: alexJwt })).status, 400);
        assert.strictEqual((await post(99999, { message: 'hi' }, { cookie: alexJwt })).status, 404);
    });

    await check('anonymous comments: sanitized anon_name; the shared 20-per-10-minutes budget per address', async () => {
        const ip = '203.0.113.77';
        const r = await post(vod.id, { message: 'drive-by', anon_name: '<b>Ghost</b>!' }, { ip });
        assert.strictEqual(r.status, 201, r.text);
        const c = r.json().comment;
        assert.strictEqual(c.author, null);
        assert.strictEqual(c.anon_name, 'bGhostb');
        assert.strictEqual(c.can_delete, false);
        // The paste API and the comment API draw from the same anonymous budget.
        for (let i = 0; i < 18; i++) assert.strictEqual((await call('/api/pastes', { method: 'POST', json: { content: `anon ${i}` }, ip })).status, 201);
        assert.strictEqual((await post(vod.id, { message: 'one more' }, { ip })).status, 201);
        const over = await post(vod.id, { message: 'too many' }, { ip });
        assert.strictEqual(over.status, 429);
        assert.strictEqual((await post(vod.id, { message: 'signed in is fine' }, { cookie: samJwt, ip })).status, 201);
    });

    await check('per-person limits: cooldown, duplicate text, per-minute cap — the same person via a service too', async () => {
        const { createCommentService } = require('../server/comments/service');
        const strict = createCommentService({ db: t.db, limits: { comments: { cooldownSec: 10, perMinute: 5 } } });
        const who = { kind: 'user', subject: ids.newId('user'), staff: false, origin: 'user' };
        await strict.add(who, vod.id, { message: 'one' });
        await assert.rejects(strict.add(who, vod.id, { message: 'two' }), (e) => e.status === 429 && /wait/.test(e.message));
        const loose = createCommentService({ db: t.db, limits: { comments: { cooldownSec: 0, perMinute: 3 } } });
        await loose.add(who, vod.id, { message: 'a' });
        await assert.rejects(loose.add(who, vod.id, { message: 'a' }), (e) => e.status === 400 && e.code === 'request.duplicate');
        await loose.add(who, vod.id, { message: 'b' });
        await loose.add(who, vod.id, { message: 'c' });
        await assert.rejects(loose.add({ kind: 'service', subject: who.subject, origin: 'user', claims: { cap: [WRITE] } }, vod.id, { message: 'd' }), (e) => e.status === 429);
    });

    await check('replies nest one level: a reply to a reply joins the top-level comment; foreign parents refused', async () => {
        const top = (await post(vod.id, { message: 'top level' }, { cookie: alexJwt })).json().comment;
        const r1 = (await post(vod.id, { message: 'reply', parent_id: top.id }, { cookie: samJwt })).json().comment;
        const r2 = await post(vod.id, { message: 'reply to reply', parent_id: r1.id }, { cookie: alexJwt });
        assert.strictEqual(r2.json().comment.parent_id, top.id);
        assert.strictEqual(r2.json().comment.reply_to_id, r1.id);
        assert.strictEqual(r2.json().comment.reply_to.display_name, 'Sam');
        assert.strictEqual(r2.json().comment.reply_to.username, 'sam');
        assert.strictEqual(r2.json().comment.reply_to.subject, sam.subject_id, 'the reply target carries their subject for the name markup');
        const r3 = (await post(vod.id, { message: 'third reply', parent_id: top.id },
            { token: svc([WRITE]), headers: { 'x-ov-subject': ids.newId('user') } })).json().comment;
        const other = (await resolve({ service: 'live', type: 'stream', id: '456' })).json().thread;
        assert.strictEqual((await post(other.id, { message: 'cross', parent_id: top.id }, { cookie: alexJwt })).status, 400);
        const page = (await call(`/api/v1/comments/threads/${vod.id}?limit=100`)).json();
        const shown = page.comments.find((c) => c.id === top.id);
        assert.strictEqual(shown.reply_count, 3);
        assert.deepStrictEqual(shown.replies.map((r) => r.message), ['reply', 'reply to reply']);
        assert.ok(page.comments.every((c) => c.parent_id === null), 'only top-level comments at the top');
        const replies = (await call(`/api/v1/comments/threads/${vod.id}?parent=${top.id}&after=${r1.id}`)).json();
        assert.deepStrictEqual(replies.comments.map((c) => c.message), ['reply to reply', 'third reply']);
        assert.strictEqual(replies.comments[0].reply_to_id, r1.id);
        assert.strictEqual(replies.comments[1].id, r3.id);
    });

    await check('pagination: ?after= cursor, oldest first by default, ?sort=new newest first, next_cursor ends', async () => {
        const th = (await resolve({ service: 'blog', type: 'post', id: 'pagination' })).json().thread;
        const made = [];
        for (let i = 1; i <= 7; i++) made.push((await post(th.id, { message: `m${i}` }, { token: svc([WRITE]), headers: { 'x-ov-subject': sam.subject_id } })).json().comment);
        const seen = [];
        let cursor = '';
        for (let guard = 0; guard < 10; guard++) {
            const r = (await call(`/api/v1/comments/threads/${th.id}?limit=3${cursor ? `&after=${cursor}` : ''}`)).json();
            seen.push(...r.comments.map((c) => c.message));
            if (!r.next_cursor) break;
            cursor = r.next_cursor;
        }
        assert.deepStrictEqual(seen, ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']);
        const newest = (await call(`/api/v1/comments/threads/${th.id}?limit=2&sort=new`)).json();
        assert.deepStrictEqual(newest.comments.map((c) => c.message), ['m7', 'm6']);
        const next = (await call(`/api/v1/comments/threads/${th.id}?limit=2&sort=new&after=${newest.next_cursor}`)).json();
        assert.deepStrictEqual(next.comments.map((c) => c.message), ['m5', 'm4']);
        for (const [c, who] of [[made[0], alexJwt], [made[0], samJwt], [made[2], alexJwt]]) {
            assert.strictEqual((await call(`/api/v1/comments/${c.id}/votes`, { method: 'POST', json: { value: 1 }, cookie: who })).status, 200);
        }
        const top = (await call(`/api/v1/comments/threads/${th.id}?limit=2&sort=top`)).json();
        assert.deepStrictEqual(top.comments.map((c) => c.message), ['m1', 'm3']);
        const topNext = (await call(`/api/v1/comments/threads/${th.id}?limit=2&sort=top&after=${encodeURIComponent(top.next_cursor)}`)).json();
        assert.deepStrictEqual(topNext.comments.map((c) => c.message), ['m7', 'm6']);
        assert.strictEqual((await call(`/api/v1/comments/threads/${th.id}?sort=top&after=abc`)).status, 400);
        assert.strictEqual((await call(`/api/v1/comments/threads/${th.id}?after=abc`)).status, 400);
    });

    await check('comment attachments upload through Community, are owner-validated, render on both paste and thread reads, and clear on removal', async () => {
        const fileOwner = net.addUser({ network_user_id: 27, username: 'fileowner', display_name: 'File Owner' });
        const fileOwnerJwt = net.sign({ id: 27, subject_id: fileOwner.subject_id, username: 'fileowner', display_name: 'File Owner', role: 'user' });
        const stranger = net.addUser({ network_user_id: 28, username: 'attachmentstranger', display_name: 'Attachment Stranger' });
        const strangerJwt = net.sign({ id: 28, subject_id: stranger.subject_id, username: 'attachmentstranger', display_name: 'Attachment Stranger', role: 'user' });
        const slug = (await t.app.locals.pastes.createText({ kind: 'user', subject: fileOwner.subject_id, origin: 'user' }, { content: 'comment file', visibility: 'public' })).slug;
        const ref = { service: 'community', type: 'paste', id: slug };
        const form = new FormData();
        form.set('ref', JSON.stringify(ref));
        form.set('file', new Blob([Buffer.from('picture bytes')], { type: 'image/png' }), 'look.png');
        const uploaded = await t.get('/api/v1/comments/attachments', { method: 'POST', headers: { authorization: `Bearer ${fileOwnerJwt}` }, body: form });
        assert.strictEqual(uploaded.status, 201, uploaded.text);
        const attachment = uploaded.json().attachment;
        assert.strictEqual(attachment.name, 'look.png');
        assert.strictEqual(attachment.storage.provider, 'media');
        assert.deepStrictEqual(attachment.access.readers, [fileOwner.subject_id]);

        const thread = (await resolve(ref)).json().thread;
        const added = await post(thread.id, { message: 'with picture', attachments: [attachment] }, { cookie: fileOwnerJwt });
        assert.strictEqual(added.status, 201, added.text);
        assert.deepStrictEqual(added.json().comment.attachments.map((a) => a.id), [attachment.id]);
        const paste = (await call(`/api/pastes/${slug}/comments`)).json();
        assert.deepStrictEqual(paste.comments[0].attachments.map((a) => a.id), [attachment.id]);
        const html = await t.get(`/c/${thread.id}`);
        assert.match(html.text, new RegExp(`<img src="https://openvibe\\.media/o/${attachment.id}"`));

        const stolen = await post(thread.id, { message: 'stolen', attachments: [attachment] }, { cookie: strangerJwt });
        assert.strictEqual(stolen.status, 400);
        const removed = await call(`/api/v1/comments/${added.json().comment.id}`, { method: 'DELETE', cookie: fileOwnerJwt });
        assert.strictEqual(removed.status, 200);
        const after = (await call(`/api/v1/comments/threads/${thread.id}`)).json();
        assert.deepStrictEqual(after.comments, []);
        await t.app.locals.commentUndo.purgeNow(Date.now() + require('../server/comments/undo').UNDO_MS + 1000);   // the author's delete clears when its undo window passes
        assert.strictEqual((await t.db.prepare('SELECT COUNT(*) AS n FROM comment_attachments WHERE media_id = ?').get(attachment.id)).n, 0);
        assert.ok(t.media.deletes.includes(attachment.id), 'removing the comment retires its Community Media object');

        // A picture alone is a comment (the owner, 11-12: "it shouldn't require you to type text if you just put a
        // picture"); with neither words nor a file it is still refused.
        const form2 = new FormData();
        form2.set('ref', JSON.stringify(ref));
        form2.set('file', new Blob([Buffer.from('second picture')], { type: 'image/png' }), 'only.png');
        const up2 = (await t.get('/api/v1/comments/attachments', { method: 'POST', headers: { authorization: `Bearer ${fileOwnerJwt}` }, body: form2 })).json().attachment;
        const quiet = await post(thread.id, { message: '', attachments: [up2] }, { cookie: fileOwnerJwt });
        assert.strictEqual(quiet.status, 201, quiet.text);
        assert.deepStrictEqual([quiet.json().comment.message, quiet.json().comment.attachments.map((a) => a.id)], ['', [up2.id]], 'a picture with no caption');
        const page2 = await t.get(`/c/${thread.id}`);
        assert.match(page2.text, new RegExp(`<img src="https://openvibe\\.media/o/${up2.id}"`), 'and it shows');
        const bare = await post(thread.id, { message: '  ' }, { cookie: fileOwnerJwt });
        assert.strictEqual(bare.status, 400);
        assert.strictEqual(bare.json().code, 'comment.empty');
    });

    await check('section reactions: one thread per post, the section id is the key; people only', async () => {
        const ref = { service: 'blog', type: 'post', id: 'pst_1' };
        const thread = (await resolve(ref, { cookie: alexJwt })).json().thread;
        const react = (json, who) => call(`/api/v1/comments/threads/${thread.id}/section-reactions`, { method: 'POST', json, ...who });
        const counts = (who = {}) => call(`/api/v1/comments/threads/${thread.id}/section-reactions`, { ...who });

        const first = await react({ section_id: 'blueprint-rework', value: 1 }, { cookie: alexJwt });
        assert.strictEqual(first.status, 200, first.text);
        assert.strictEqual((await react({ section_id: 'blueprint-rework', value: 1 }, { cookie: samJwt })).status, 200);
        assert.strictEqual((await react({ section_id: 'blueprint-rework', value: -1 }, { cookie: samJwt })).status, 200, 'reacting again replaces the row');
        let out = (await counts({ cookie: alexJwt })).json();
        assert.deepStrictEqual(out.sections['blueprint-rework'], { up: 1, down: 1, mine: 1 });
        assert.strictEqual(out.sections['other-section'], undefined, 'a section nobody reacted to is not a section');

        assert.strictEqual((await react({ section_id: 'blueprint-rework', value: 0 }, { cookie: samJwt })).status, 200);
        out = (await counts()).json();
        assert.deepStrictEqual(out.sections['blueprint-rework'], { up: 1, down: 0, mine: 0 });

        assert.strictEqual((await react({ section_id: 'Not A Slug', value: 1 }, { cookie: alexJwt })).status, 400, 'the section id must be a slug');
        assert.strictEqual((await react({ section_id: 'ok', value: 2 }, { cookie: alexJwt })).status, 400);
        assert.strictEqual((await react({ section_id: 'ok', value: 1 }, {})).status, 401, 'anonymous cannot react');
        assert.strictEqual((await react({ section_id: 'ok', value: 1 }, { token: svc([WRITE]) })).status, 401, 'a service must name the person');
    });

    await check('votes: add, change, remove; score recomputed; my_vote; people only', async () => {
        const c = (await post(vod.id, { message: 'vote on me' }, { cookie: alexJwt })).json().comment;
        const vote = (value, who) => call(`/api/v1/comments/${c.id}/votes`, { method: 'POST', json: { value }, ...who });
        assert.deepStrictEqual((await vote(1, { cookie: samJwt })).json(), { comment_id: c.id, score: 1, upvotes: 1, downvotes: 0, my_vote: 1 });
        assert.strictEqual((await vote(1, { cookie: alexJwt })).json().score, 2);
        assert.deepStrictEqual((await vote(-1, { cookie: samJwt })).json(), { comment_id: c.id, score: 0, upvotes: 1, downvotes: 1, my_vote: -1 });
        assert.strictEqual((await vote(0, { cookie: samJwt })).json().score, 1);
        assert.strictEqual((await vote(0, { cookie: samJwt })).json().score, 1, 'removing twice is harmless');
        assert.strictEqual((await vote(2, { cookie: samJwt })).status, 400);
        assert.strictEqual((await vote(1, {})).status, 401, 'anonymous cannot vote');
        assert.strictEqual((await vote(1, { token: svc([WRITE]) })).status, 401, 'a service must name the person');
        assert.strictEqual((await vote(-1, { token: svc([WRITE]), headers: { 'x-ov-subject': sam.subject_id } })).json().score, 0);
        const page = (await call(`/api/v1/comments/threads/${vod.id}?limit=100`, { cookie: alexJwt })).json();
        assert.strictEqual(page.comments.find((x) => x.id === c.id).my_vote, 1);
        assert.strictEqual((await t.db.prepare('SELECT COUNT(*) AS n FROM comment_votes WHERE comment_id = ?').get(c.id)).n, 2);
    });

    await check('delete: author or staff; others 403; tombstone keeps replies; counts follow', async () => {
        const top = (await post(vod.id, { message: 'to be deleted' }, { cookie: alexJwt })).json().comment;
        await post(vod.id, { message: 'a reply that stays', parent_id: top.id }, { cookie: samJwt });
        const before = (await t.db.prepare('SELECT comment_count FROM comment_threads WHERE access_id = ?').get(vod.id)).comment_count;
        assert.strictEqual((await call(`/api/v1/comments/${top.id}`, { method: 'DELETE', cookie: samJwt })).status, 403);
        assert.strictEqual((await call(`/api/v1/comments/${top.id}`, { method: 'DELETE' })).status, 401);
        assert.strictEqual((await call(`/api/v1/comments/${top.id}`, { method: 'DELETE', token: svc([WRITE]), headers: { 'x-ov-subject': sam.subject_id } })).status, 403);
        const ok = await call(`/api/v1/comments/${top.id}`, { method: 'DELETE', cookie: alexJwt });
        assert.strictEqual(ok.status, 200, ok.text);
        assert.strictEqual((await t.db.prepare('SELECT comment_count FROM comment_threads WHERE access_id = ?').get(vod.id)).comment_count, before - 1);
        assert.strictEqual((await t.db.prepare('SELECT message FROM comments WHERE id = ?').get(top.id)).message, 'to be deleted', 'kept for its undo window');
        await t.app.locals.commentUndo.purgeNow(Date.now() + require('../server/comments/undo').UNDO_MS + 1000);   // the author's delete clears when its undo window passes
        assert.strictEqual((await t.db.prepare('SELECT message FROM comments WHERE id = ?').get(top.id)).message, '', 'scrubbed');
        const page = (await call(`/api/v1/comments/threads/${vod.id}?limit=100`)).json();
        const tomb = page.comments.find((c) => c.id === top.id);
        assert.ok(tomb && tomb.deleted && tomb.message === null && tomb.author === null);
        assert.deepStrictEqual(tomb.replies.map((r) => r.message), ['a reply that stays']);
        assert.strictEqual((await call(`/api/v1/comments/${top.id}`, { method: 'DELETE', cookie: alexJwt })).status, 404);
        const staffTarget = (await post(vod.id, { message: 'staff removes this' }, { cookie: samJwt })).json().comment;
        assert.strictEqual((await call(`/api/v1/comments/${staffTarget.id}`, { method: 'DELETE', cookie: adminJwt })).status, 200);
        const viaService = (await post(vod.id, { message: 'service staff removes this' }, { cookie: samJwt })).json().comment;
        const noVouch = await call(`/api/v1/comments/${viaService.id}`, { method: 'DELETE', token: svc([WRITE, MOD]), headers: { 'x-ov-subject': alex.subject_id } });
        assert.strictEqual(noVouch.status, 403, 'acting for a non-staff person');
        const vouch = await call(`/api/v1/comments/${viaService.id}`, { method: 'DELETE', token: svc([WRITE, MOD]), headers: { 'x-ov-subject': alex.subject_id, 'x-ov-staff': '1' } });
        assert.strictEqual(vouch.status, 200, vouch.text);
    });

    await check('visibility: services need comment.moderate; locked = read-only; hidden = 404 except moderators', async () => {
        const th = (await resolve({ service: 'live', type: 'channel', id: 'vis-1' })).json().thread;
        const c = (await post(th.id, { message: 'before lock' }, { cookie: samJwt })).json().comment;
        const put = (visibility, who) => call(`/api/v1/comments/threads/${th.id}/visibility`, { method: 'PUT', json: { visibility }, ...who });
        assert.strictEqual((await put('locked', { token: svc([WRITE]) })).status, 403);
        assert.strictEqual((await put('locked', { cookie: alexJwt })).status, 403, 'people are not moderators');
        assert.strictEqual((await put('bogus', { token: svc([MOD]) })).status, 400);
        const locked = await put('locked', { token: svc([MOD]) });
        assert.strictEqual(locked.status, 200, locked.text);
        assert.strictEqual(locked.json().thread.visibility, 'locked');
        const blocked = await post(th.id, { message: 'after lock' }, { cookie: samJwt });
        assert.strictEqual(blocked.status, 403);
        assert.strictEqual(blocked.json().code, 'thread.locked');
        assert.strictEqual((await call(`/api/v1/comments/${c.id}/votes`, { method: 'POST', json: { value: 1 }, cookie: alexJwt })).status, 403);
        const read = (await call(`/api/v1/comments/threads/${th.id}`)).json();
        assert.strictEqual(read.comments.length, 1);
        assert.strictEqual(read.viewer.can_comment, false);
        assert.strictEqual((await post(th.id, { message: 'staff may' }, { cookie: adminJwt })).status, 201);

        assert.strictEqual((await put('hidden', { cookie: adminJwt })).status, 200, 'staff browsers too');
        assert.strictEqual((await call(`/api/v1/comments/threads/${th.id}`)).status, 404);
        assert.strictEqual((await call(`/api/v1/comments/threads/${th.id}`, { cookie: samJwt })).status, 404);
        assert.strictEqual((await post(th.id, { message: 'hidden?' }, { cookie: samJwt })).status, 404);
        assert.strictEqual((await call(`/api/v1/comments/${c.id}`, { method: 'DELETE', cookie: samJwt })).status, 404);
        const again = (await resolve({ service: 'live', type: 'channel', id: 'vis-1' })).json().thread;
        assert.deepStrictEqual(again, { id: th.id, access_id: th.id, ref: { service: 'live', type: 'channel', id: 'vis-1' }, visibility: 'hidden', comment_count: null });
        const mod = await call(`/api/v1/comments/threads/${th.id}`, { token: svc([MOD]) });
        assert.strictEqual(mod.status, 200);
        assert.strictEqual(mod.json().comments.length, 2);
        assert.strictEqual((await put('public', { token: svc([MOD]) })).json().thread.visibility, 'public');
        assert.strictEqual((await post(th.id, { message: 'open again' }, { cookie: samJwt })).status, 201);
    });

    await check('AI comments from a service: origin ai, never attributed, labelled', async () => {
        const r = await post(vod.id, { message: 'summary of the stream', anon_name: 'Pretender' }, { token: svc([WRITE]), headers: { 'x-ov-origin': 'ai', 'x-ov-subject': alex.subject_id } });
        assert.strictEqual(r.status, 201, r.text);
        const c = r.json().comment;
        assert.strictEqual(c.origin, 'ai');
        assert.strictEqual(c.author.subject, null);
        assert.strictEqual(c.author.is_ai, true);
        assert.strictEqual(c.display_name, 'OpenVibe AI');
        assert.strictEqual(c.anon_name, null);
        assert.strictEqual((await t.db.prepare('SELECT author_subject FROM comments WHERE id = ?').get(c.id)).author_subject, null);
        assert.strictEqual((await call(`/api/v1/comments/threads/${vod.id}`, { token: svc(['community.pulse.write']) })).status, 403, 'reads need a comment capability');
    });

    await check('thread ids cannot be enumerated: browsers need the access id, sequential ids are for services', async () => {
        // Every request from its own address: this test makes more calls than the /api/ read limiter allows one.
        let n = 0;
        const ipOf = () => `198.18.${(n >> 8) & 255}.${(n++ & 255)}`;
        const call = (p, o = {}) => call0(p, { ip: ipOf(), ...o });
        const post = (id, json, who = {}) => call(`/api/v1/comments/threads/${id}/comments`, { method: 'POST', json, ...who });
        const resolve = (ref, who = {}) => call('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref }, ...who });
        // A service resolves (Blog, Wiki, Deals, Live): it is handed the access id, as a browser is (C-14).
        const svcW = svc([WRITE]);
        const made = await resolve({ service: 'wiki', type: 'page', id: 'pg_private_space_1' }, { token: svcW });
        assert.strictEqual(made.status, 201, made.text);
        const th = made.json().thread;
        assert.match(th.access_id, /^cth_[A-Za-z0-9_-]{22}$/);
        assert.strictEqual(th.id, th.access_id, 'services are handed the access id');
        assert.strictEqual((await post(th.id, { message: 'said by a service' }, { token: svcW, headers: { 'x-ov-subject': alex.subject_id } })).status, 201);
        const bySvc = await call(`/api/v1/comments/threads/${th.id}`, { token: svcW });
        assert.strictEqual(bySvc.status, 200, 'services read by access id');
        assert.strictEqual(bySvc.json().comments[0].thread_id, th.access_id, 'and comments name the thread by it');
        // The sequential id opens nothing, for a service either (C-14).
        const seq = (await t.db.prepare('SELECT id FROM comment_threads WHERE access_id = ?').get(th.access_id)).id;
        assert.strictEqual((await call(`/api/v1/comments/threads/${seq}`, { token: svcW })).status, 404, 'a sequential id opens nothing, for a service either');

        // Browsers walking ids 1..N find nothing, signed in or not, staff included.
        const max = (await t.db.prepare('SELECT MAX(id) AS m FROM comment_threads').get()).m;
        for (let id = 1; id <= max; id++) {
            for (const who of [{}, { cookie: samJwt }, { token: alexJwt }, { cookie: adminJwt }]) {
                const r = await call(`/api/v1/comments/threads/${id}`, who);
                assert.strictEqual(r.status, 404, `GET /threads/${id} as ${JSON.stringify(Object.keys(who))}`);
                assert.strictEqual(r.json().code, 'thread.not_found');
            }
        }
        assert.strictEqual((await post(seq, { message: 'guessing' }, { cookie: samJwt })).status, 404);
        assert.strictEqual((await post(seq, { message: 'guessing' })).status, 404);
        assert.strictEqual((await call(`/api/v1/comments/threads/${seq}/visibility`, { method: 'PUT', json: { visibility: 'locked' }, cookie: adminJwt })).status, 404);
        for (const bad of ['cth_short', `${th.access_id}x`, `cth_${'A'.repeat(22)}`, '0x1', ' 1']) {
            assert.strictEqual((await call(`/api/v1/comments/threads/${encodeURIComponent(bad)}`)).status, 404, bad);
        }

        // ...but a browser handed the access id (by resolve, or by the product's page) reads and writes as before.
        const byBrowser = await call(`/api/v1/comments/threads/${th.access_id}`, { cookie: samJwt });
        assert.strictEqual(byBrowser.status, 200, byBrowser.text);
        assert.strictEqual(byBrowser.json().thread.id, th.access_id);
        assert.strictEqual(byBrowser.json().comments[0].thread_id, th.access_id, 'no sequential id reaches a browser');
        assert.ok(!byBrowser.text.includes(`"thread_id":${seq}`));
        assert.strictEqual((await post(th.access_id, { message: 'with the handle' }, { cookie: samJwt })).status, 201);
        const again = await resolve({ service: 'live', type: 'stream', id: '123' }, { cookie: samJwt });
        assert.strictEqual(again.json().thread.id, vod.id, 'browser resolve hands out the access id');
        assert.match(vod.id, /^cth_/);
        const all = (await t.db.prepare('SELECT access_id FROM comment_threads').all()).map((r) => r.access_id);
        assert.ok(all.every(Boolean) && new Set(all).size === all.length, 'every thread has its own');
    });

    await check('CORS: OpenVibe origins get Bearer-only CORS headers; others none; preflight answers 204', async () => {
        const pre = await call(`/api/v1/comments/threads/${vod.id}/comments`, { method: 'OPTIONS', headers: { origin: 'https://openvibe.live', 'access-control-request-method': 'POST' } });
        assert.strictEqual(pre.status, 204);
        assert.strictEqual(pre.headers.get('access-control-allow-origin'), 'https://openvibe.live');
        assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
        assert.strictEqual(pre.headers.get('access-control-allow-credentials'), null);
        const evil = await call(`/api/v1/comments/threads/${vod.id}`, { headers: { origin: 'https://evil.example' } });
        assert.strictEqual(evil.headers.get('access-control-allow-origin'), null);
        const bearer = await call(`/api/v1/comments/threads/${vod.id}/comments`, { method: 'POST', token: alexJwt, headers: { origin: 'https://openvibe.live' }, json: { message: 'from live, by bearer' } });
        assert.strictEqual(bearer.status, 201, bearer.text);
        assert.strictEqual(bearer.json().comment.author.subject, alex.subject_id);
    });

    // ── Live VODs and clips: Live's /api/comments is an adapter over these threads ──
    let n2 = 0;
    const ip2 = () => `198.19.${(n2 >> 8) & 255}.${(n2++ & 255)}`;
    const callL = (p, o = {}) => call0(p, { ip: ip2(), ...o });
    const svcLive = svc([WRITE, MOD]);
    const asLive = (subject, extra = {}) => ({ token: svcLive, headers: { ...(subject ? { 'x-ov-subject': subject } : {}), ...extra } });
    let liveVod;

    await check('Live VODs and clips: only services open their threads (a private one is Live\'s call); no anonymous comments', async () => {
        for (const type of ['vod', 'clip']) {
            const ref = { service: 'live', type, id: '7001' };
            for (const who of [{}, { cookie: alexJwt }, { cookie: adminJwt }]) {
                const r = await callL('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref }, ...who });
                assert.strictEqual(r.status, 403, `browser resolve of live/${type}`);
                assert.strictEqual(r.json().code, 'ref.type_not_allowed');
            }
        }
        const r = await callL('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref: { service: 'live', type: 'vod', id: '7001', label: 'My VOD' } }, token: svcLive });
        assert.strictEqual(r.status, 201, r.text);
        liveVod = r.json().thread;
        assert.strictEqual(liveVod.id, liveVod.access_id, 'Live is handed the access id (C-14)');
        assert.strictEqual(liveVod.ref.label, 'My VOD');
        const anon = await callL(`/api/v1/comments/threads/${liveVod.access_id}/comments`, { method: 'POST', json: { message: 'drive-by', anon_name: 'Ghost' } });
        assert.strictEqual(anon.status, 401, 'anonymous browser');
        assert.strictEqual(anon.json().code, 'auth.required');
        const anonSvc = await callL(`/api/v1/comments/threads/${liveVod.id}/comments`, { method: 'POST', json: { message: 'nobody' }, token: svc([WRITE]) });
        assert.strictEqual(anonSvc.status, 401, 'a service naming nobody');
        const person = await callL(`/api/v1/comments/threads/${liveVod.id}/comments`, { method: 'POST', json: { message: 'nice vod' }, ...asLive(alex.subject_id) });
        assert.strictEqual(person.status, 201, person.text);
        assert.strictEqual(person.json().comment.author.subject, alex.subject_id);
        const byBrowser = await callL(`/api/v1/comments/threads/${liveVod.access_id}/comments`, { method: 'POST', json: { message: 'from the thread page' }, cookie: samJwt });
        assert.strictEqual(byBrowser.status, 201, 'people with the access id may comment');
    });

    await check('MediaHub upload threads require service resolve and a signed-in commenter', async () => {
        const ref = { service: 'media-hub', type: 'video', id: 'vup_01JAB2C3D4E5F6G7H8J9K0MNPQ' };
        assert.strictEqual((await callL('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref } })).status, 403);
        const opened = await callL('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref }, token: svc([WRITE]) });
        assert.strictEqual(opened.status, 201, opened.text);
        const id = opened.json().thread.id;
        assert.strictEqual((await callL(`/api/v1/comments/threads/${id}/comments`, { method: 'POST', json: { message: 'drive-by' } })).status, 401);
        assert.strictEqual((await callL(`/api/v1/comments/threads/${id}/comments`, { method: 'POST', json: { message: 'hi' }, cookie: alexJwt })).status, 201);
        const file = new FormData();
        file.set('ref', JSON.stringify(ref));
        file.set('file', new Blob([Buffer.from('video comment image')], { type: 'image/png' }), 'video.png');
        const token = svc([WRITE], { sub: 'svc:media-hub' });
        const staged = await t.get('/api/v1/comments/attachments', { method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'x-ov-subject': alex.subject_id }, body: file });
        assert.strictEqual(staged.status, 201, staged.text);
        const attached = await callL(`/api/v1/comments/threads/${id}/comments`, { method: 'POST', token,
            headers: { 'x-ov-subject': alex.subject_id }, json: { message: 'with attachment', attachments: [staged.json().attachment] } });
        assert.strictEqual(attached.status, 201, attached.text);
    });

    await check('Live stages a file for its VOD; the author claims it once and removal retires it', async () => {
        const ref = { service: 'live', type: 'vod', id: '7001' };
        const form = new FormData();
        form.set('ref', JSON.stringify(ref));
        form.set('file', new Blob([Buffer.from('live picture')], { type: 'image/png' }), 'live.png');
        const url = '/api/v1/comments/attachments';
        const browser = await t.get(url, { method: 'POST', headers: { authorization: `Bearer ${alexJwt}` }, body: form });
        assert.strictEqual(browser.status, 403);
        const token = svc([WRITE], { sub: 'svc:live' });
        const uploaded = await t.get(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-ov-subject': alex.subject_id }, body: form });
        assert.strictEqual(uploaded.status, 201, uploaded.text);
        const attachment = uploaded.json().attachment;
        const added = await callL(`/api/v1/comments/threads/${liveVod.id}/comments`, {
            method: 'POST', json: { message: 'A picture', attachments: [attachment] }, token,
            headers: { 'x-ov-subject': alex.subject_id },
        });
        assert.strictEqual(added.status, 201, added.text);
        assert.deepStrictEqual(added.json().comment.attachments.map((a) => a.id), [attachment.id]);
        const stolen = await callL(`/api/v1/comments/threads/${liveVod.id}/comments`, {
            method: 'POST', json: { message: 'Reused picture', attachments: [attachment] }, token,
            headers: { 'x-ov-subject': alex.subject_id },
        });
        assert.strictEqual(stolen.status, 400);
        const removed = await callL(`/api/v1/comments/${added.json().comment.id}`, { method: 'DELETE', token,
            headers: { 'x-ov-subject': alex.subject_id } });
        assert.strictEqual(removed.status, 200);
        await t.app.locals.commentUndo.purgeNow(Date.now() + require('../server/comments/undo').UNDO_MS + 1000);   // the author's delete clears when its undo window passes
        assert.ok(t.media.deletes.includes(attachment.id));
    });

    await check('one comment with its thread (GET /:commentId): services only, so comment ids cannot be walked to refs', async () => {
        const c = (await callL(`/api/v1/comments/threads/${liveVod.id}/comments`, { method: 'POST', json: { message: 'look me up' }, ...asLive(sam.subject_id) })).json().comment;
        const r = await callL(`/api/v1/comments/${c.id}`, asLive(sam.subject_id));
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().comment.message, 'look me up');
        assert.strictEqual(r.json().comment.can_edit, true);
        assert.deepStrictEqual(r.json().thread.ref, { service: 'live', type: 'vod', id: '7001', label: 'My VOD' });
        assert.strictEqual(r.json().thread.id, liveVod.id);
        for (const who of [{}, { cookie: samJwt }, { cookie: adminJwt }]) {
            const b = await callL(`/api/v1/comments/${c.id}`, who);
            assert.strictEqual(b.status, 404, 'browsers never get it');
        }
        assert.strictEqual((await callL(`/api/v1/comments/${c.id}`, { token: svc(['community.pulse.write']) })).status, 403);
        assert.strictEqual((await callL('/api/v1/comments/99999999', asLive())).status, 404);
    });

    await check('edit (PATCH /:commentId): the author only; edited_at; empty/too long refused; deleted is 404', async () => {
        const c = (await callL(`/api/v1/comments/threads/${liveVod.id}/comments`, { method: 'POST', json: { message: 'typo hre' }, ...asLive(alex.subject_id) })).json().comment;
        assert.strictEqual(c.edited_at, null);
        const patch = (json, who) => callL(`/api/v1/comments/${c.id}`, { method: 'PATCH', json, ...who });
        assert.strictEqual((await patch({ message: 'not yours' }, asLive(sam.subject_id))).status, 403);
        assert.strictEqual((await patch({ message: 'staff do not rewrite people' }, { cookie: adminJwt })).status, 403);
        assert.strictEqual((await patch({ message: 'x' }, {})).status, 401);
        assert.strictEqual((await patch({ message: '  ' }, asLive(alex.subject_id))).status, 400);
        assert.strictEqual((await patch({ message: 'y'.repeat(5001) }, asLive(alex.subject_id))).status, 400);
        const ok = await patch({ message: 'typo here' }, asLive(alex.subject_id));
        assert.strictEqual(ok.status, 200, ok.text);
        assert.strictEqual(ok.json().comment.message, 'typo here');
        assert.ok(ok.json().comment.edited_at, 'edited_at set');
        const byBrowser = await patch({ message: 'typo here!' }, { cookie: alexJwt });
        assert.strictEqual(byBrowser.status, 200, 'the author from a browser too');
        assert.strictEqual((await t.db.prepare('SELECT message FROM comments WHERE id = ?').get(c.id)).message, 'typo here!');
        await callL(`/api/v1/comments/${c.id}`, { method: 'DELETE', ...asLive(alex.subject_id) });
        assert.strictEqual((await patch({ message: 'back from the dead' }, asLive(alex.subject_id))).status, 404);
    });

    await check('the thread\'s own page /c/:accessId shows the same comments as the API; people comment there; hidden and guessed ids are 404', async () => {
        const api = (await callL(`/api/v1/comments/threads/${liveVod.id}?sort=top&limit=100`, asLive())).json();
        const page = await callL(`/c/${liveVod.access_id}`);
        assert.strictEqual(page.status, 200, page.text.slice(0, 300));
        assert.match(page.headers.get('content-type'), /text\/html/);
        assert.match(page.text, /<meta name="robots" content="noindex,nofollow">/);
        assert.match(page.text, /Comments on My VOD/);
        assert.match(page.text, /href="https:\/\/openvibe\.live\/vod\/7001"/, 'links back to the VOD');
        const live = api.comments.filter((c) => !c.deleted).map((c) => c.message);
        assert.ok(live.length >= 3);
        for (const m of live) assert.ok(page.text.includes(m), `page shows "${m}"`);
        const order = live.map((m) => page.text.indexOf(m));
        assert.deepStrictEqual(order, [...order].sort((a, b) => a - b), 'Top order matches the API');
        assert.match(page.text, /Sign in to comment/, 'anonymous visitors are asked to sign in');

        const form = (body, who) => t.get(`/c/${liveVod.access_id}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip2(), ...(who.origin ? { origin: who.origin } : {}) }, body, cookies: who.cookie ? [`ov_token=${who.cookie}`] : [] });
        const empty = await form('message=+', { cookie: samJwt, origin: 'https://openvibe.community' });
        assert.strictEqual(empty.status, 400);
        assert.match(empty.text, /Write something or attach a picture/, 'the page explains the error');
        const made = await form('message=said+on+Community', { cookie: samJwt });
        assert.strictEqual(made.status, 303, made.text.slice(0, 200));
        assert.match(made.headers.get('location'), new RegExp(`^/c/${liveVod.access_id}#comment-\\d+$`));
        const seen = (await callL(`/api/v1/comments/threads/${liveVod.id}?sort=new`, asLive())).json();
        assert.strictEqual(seen.comments[0].message, 'said on Community', 'Live reads the comment made on the page');
        assert.strictEqual(seen.comments[0].author.subject, sam.subject_id);
        const anonForm = await form('message=who+am+i', {});
        assert.strictEqual(anonForm.status, 303);
        assert.match(anonForm.headers.get('location'), /^\/auth\/login/);
        const foreign = await form('message=csrf', { cookie: samJwt, origin: 'https://evil.example' });
        assert.strictEqual(foreign.status, 403);

        const liveSeq = (await t.db.prepare('SELECT id FROM comment_threads WHERE access_id = ?').get(liveVod.access_id)).id;
        assert.strictEqual((await callL(`/c/${liveSeq}`)).status, 404, 'the sequential id opens nothing');
        assert.strictEqual((await callL(`/c/cth_${'A'.repeat(22)}`)).status, 404);
        await callL(`/api/v1/comments/threads/${liveVod.id}/visibility`, { method: 'PUT', json: { visibility: 'hidden' }, token: svcLive });
        assert.strictEqual((await callL(`/c/${liveVod.access_id}`)).status, 404, 'hidden threads are missing');
        await callL(`/api/v1/comments/threads/${liveVod.id}/visibility`, { method: 'PUT', json: { visibility: 'public' }, token: svcLive });
        assert.strictEqual((await callL(`/c/${liveVod.access_id}`)).status, 200);
    });

    await t.close();
    done();
})();
