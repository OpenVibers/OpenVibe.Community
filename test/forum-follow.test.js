'use strict';
/**
 * Follow a forum (migrations/0042, server/forum/follows.js; Codex's walk 12-08: "no in-site forum Follow"; the thread's
 * old "Follow" button was only its RSS feed): a signed-in person follows a forum they can read, and each new topic there
 * reaches its followers, never its author, as one network notification. And a thread's author deletes their own
 * thread from a Delete button, not from a "Moderate" menu.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { check, done } = require('./helpers/app');
const { testDb } = require('./helpers/db');
const { createForumService } = require('../server/forum/service');
const { createFollows } = require('../server/forum/follows');
const forumPages = require('../server/render/forum');

(async () => {
    const db = await testDb();
    const pushes = [];
    const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'svc-token', token_type: 'Bearer', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.endsWith('/internal/notifications/push-bulk')) {
            pushes.push({ auth: (init.headers || {}).Authorization || (init.headers || {}).authorization, body: JSON.parse(init.body) });
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
    };
    const config = { networkInternalUrl: 'http://network.test', baseUrl: 'https://openvibe.community', oauth: { clientId: 'community', clientSecret: 'shh' } };
    const follows = createFollows({ db, config, fetchImpl, log: { warn() {} } });
    const forum = createForumService({ db, follows, limits: { threads: { cooldownSec: 0, perMinute: 100 }, posts: { cooldownSec: 0, perMinute: 100 }, threadsPerDay: 0 } });
    const store = require('../server/pastes/store');
    const sam = ids.newId('user');
    const alex = ids.newId('user');
    await store.upsertProjection(db, { subject_id: sam, username: 'sam', display_name: 'Sam' });
    await store.upsertProjection(db, { subject_id: alex, username: 'alex', display_name: 'Alex' });
    const samV = { kind: 'user', subject: sam, staff: false };
    const alexV = { kind: 'user', subject: alex, staff: false };
    const guestV = { kind: 'guest' };

    await check('a guest is asked to sign in; a person follows and stops', async () => {
        await assert.rejects(() => forum.follow(guestV, 'general', true), (e) => e.status === 401);
        assert.deepStrictEqual(await forum.followState(guestV, 'general'), { following: false, followers: 0, signedIn: false });
        let out = await forum.follow(samV, 'general', true);
        assert.deepStrictEqual([out.following, out.followers], [true, 1]);
        out = await forum.follow(samV, 'general', true);
        assert.deepStrictEqual([out.following, out.followers], [true, 1], 'following twice is still once');
        out = await forum.follow(samV, 'general', false);
        assert.deepStrictEqual([out.following, out.followers], [false, 0]);
        await forum.follow(samV, 'general', true);
        assert.deepStrictEqual(await forum.followState(samV, 'general'), { following: true, followers: 1, signedIn: true });
    });

    await check('a new topic reaches the followers, never its author, as one notification', async () => {
        await forum.follow(alexV, 'general', true);
        pushes.length = 0;
        const { thread } = await forum.createThread(alexV, 'general', { title: 'Who is streaming tonight', body: 'Asking for a friend' });
        assert.strictEqual(pushes.length, 1, JSON.stringify(pushes));
        const { body, auth } = pushes[0];
        assert.deepStrictEqual(body.subjects, [sam], 'Sam hears of it; Alex wrote it');
        assert.strictEqual(auth, 'Bearer svc-token');
        assert.match(body.title, /^New in /);
        assert.strictEqual(body.message, 'Who is streaming tonight');
        assert.strictEqual(body.url, `https://openvibe.community/forum/general/${thread.slug}`);
        assert.strictEqual(body.service, 'community');
    });

    await check('nobody following: nothing is sent; a members-only topic is never announced', async () => {
        await forum.follow(samV, 'general', false);
        await forum.follow(alexV, 'general', false);
        pushes.length = 0;
        await forum.createThread(alexV, 'general', { title: 'Nobody is listening here', body: 'Quiet' });
        assert.strictEqual(pushes.length, 0);
        const n = await follows.threadCreated({ title: 'Secret', slug: 's', author_subject: alex, members_only_owner: alex }, { id: 1, slug: 'general', name: 'General', visibility: 'public' });
        assert.strictEqual(n, 0);
    });

    await check('the pages: Follow beside RSS (the old "Follow" was only RSS), a guest\'s Follow signs in first', async () => {
        const space = { slug: 'general', name: 'General' };
        const on = forumPages.followForm(space, { following: true, followers: 3, signedIn: true }, '/forum/general/t');
        assert.ok(/action="\/forum\/general\/follow"/.test(on) && /name="on" value="0"/.test(on) && /aria-pressed="true"/.test(on) && />Following</.test(on) && /3 followers/.test(on), on);
        const off = forumPages.followForm(space, { following: false, followers: 0, signedIn: true }, '/forum/general');
        assert.ok(/name="on" value="1"/.test(off) && />Follow</.test(off) && !/follow-count/.test(off), off);
        const guest = forumPages.followForm(space, { following: false, followers: 1, signedIn: false }, '/forum/general/t');
        assert.ok(/href="\/auth\/login\?next=%2Fforum%2Fgeneral%2Ft"/.test(guest), guest);
        assert.strictEqual(forumPages.followForm(space, null, '/forum/general'), '', 'no Follow where it is not offered');
    });

    await check('a thread\'s own author deletes it from a Delete button with one line to confirm, not from "Moderate"', async () => {
        const base = '/forum/general/mine';
        const own = forumPages.modActions({ base, space: { slug: 'general' }, thread: { members_only: false }, viewer: { can_delete: true } });
        assert.ok(/own-delete/.test(own) && /aria-label="Delete this thread"/.test(own) && /action="\/forum\/general\/mine\/delete"/.test(own) && /every reply/.test(own), own);
        assert.ok(!/Moderate/.test(own), 'not under Moderate');
        const mod = forumPages.modActions({ base, space: { slug: 'general' }, thread: { members_only: false }, viewer: { can_delete: true, can_moderate: true } });
        assert.ok(/Moderate/.test(mod), 'a moderator keeps the Moderate menu');
        assert.strictEqual(forumPages.modActions({ base, space: {}, thread: {}, viewer: {} }), '');
    });

    await check('a person\'s follows are exported with their account and erased with it', async () => {
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'identity', 'account-data.js'), 'utf8');
        assert.ok(src.includes("['forum_follows.json', 'forum_follows', 'subject_id']"), 'exported');
        assert.ok(/\['forum_follows', `subject_id IN \$\{S\}`, 'forum_follows'\]/.test(src), 'erased');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
