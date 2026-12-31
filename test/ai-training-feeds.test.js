'use strict';
/**
 * "Use my public posts for AI training" beyond the thread page (server/identity/ai-training.js sendTraining), with
 * COMMUNITY_AI_TRAINING on: the thread JSON API, the forum RSS feeds (all threads, one space, one thread) and the paste
 * RSS/Atom/JSON feeds say X-Robots-Tag noai, noimageai when anyone whose words are in them said no, and nothing while
 * everybody said yes. A paste feed's ETag changes with the answer, so a cache cannot keep the old header by a 304.
 * Network not answering is a no. With the switch off (the default) nothing is asked and nothing changes.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/app');

const SECRET = `whsec_${'cd'.repeat(32)}`;

const LIMITS = { forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } };
const PASTE_FEEDS = ['/feed.xml', '/feed.atom', '/feed.json'];
const noAi = (r) => /noai, noimageai/.test(r.headers.get('x-robots-tag') || '');

async function start(env) {
    process.env.COMMUNITY_EVENTS_SECRET = SECRET;
    const t = await boot({ authority: 'community', appOpts: LIMITS, env });
    let n = 40;
    const person = (username) => {
        const u = t.network.addUser({ network_user_id: n++, username, display_name: username });
        return { ...u, jwt: t.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username, display_name: username, role: 'user' }) };
    };
    const call = (path, { method = 'GET', who, json, headers = {} } = {}) => t.get(path, {
        method, headers: { ...(json ? { 'content-type': 'application/json' } : {}), ...headers }, body: json ? JSON.stringify(json) : undefined,
        cookies: who ? [`ov_token=${who.jwt}`] : [],
    });
    const thread = async (who, title, space = 'general') => {
        const r = await call(`/api/v1/spaces/${space}/threads`, { method: 'POST', who, json: { title, body: `${title}: what do you think?` } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().thread.slug;
    };
    const reply = async (who, slug, body) => {
        const r = await call(`/api/v1/spaces/general/threads/${slug}/posts`, { method: 'POST', who, json: { body } });
        assert.strictEqual(r.status, 201, r.text);
    };
    const paste = async (who, content) => {
        const r = await call('/api/pastes', { method: 'POST', who, json: { content } });
        assert.ok(r.status < 300, r.text);
        require('../server/pastes/catalog').reset();   // the latest-pastes window is held 2 s
    };
    // network.ai_training.changed, as Events delivers it (server/pulse/consumer.js).
    const turnOff = async (subject, revision) => {
        const event = { event_id: ids.newId('event'), event_type: 'network.ai_training.changed', version: 1, source: 'network', visibility: 'internal',
            timestamp: new Date().toISOString(), actor: { type: 'user', id: subject }, subject: { type: 'user', id: subject },
            payload: { subject_id: subject, revision, use_for_training: false } };
        const body = JSON.stringify({ event, seq: 1 });
        const r = await fetch(`${t.base}/internal/events`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
        assert.strictEqual((await r.json()).outcome, 'ai_training:applied');
    };
    return { t, person, call, thread, reply, paste, turnOff };
}

(async () => {
    let s = await start({ COMMUNITY_AI_TRAINING: '1' });
    const alex = s.person('alex'), kim = s.person('kim'), dana = s.person('dana');
    s.t.network.aiTraining.people.set(dana.subject_id, { use: false, revision: 1 });
    const open = await s.thread(alex, 'Everybody on');
    await s.reply(kim, open, 'agreed');
    await s.paste(kim, 'kim wrote this');

    let etags;
    await check('everybody on: the thread JSON and every feed say nothing about AI training', async () => {
        for (const path of [`/api/v1/spaces/general/threads/${open}`, '/forum/feed.xml', '/forum/general/feed.xml', `/forum/general/${open}/feed.xml`, ...PASTE_FEEDS]) {
            const r = await s.call(path);
            assert.strictEqual(r.status, 200, `${path}: ${r.text}`);
            assert.ok(!noAi(r), `${path}: ${r.headers.get('x-robots-tag')}`);
        }
        assert.ok(s.t.network.aiTraining.checks.flat().includes(alex.subject_id), 'Network was asked');
        etags = {};
        for (const path of PASTE_FEEDS) etags[path] = (await s.call(path)).headers.get('etag');
    });

    await check('a reply by a person who said no: the thread JSON and that thread\'s feed say noai; the thread lists do not', async () => {
        await s.reply(dana, open, 'my two cents');
        const api = await s.call(`/api/v1/spaces/general/threads/${open}`);
        assert.strictEqual(api.status, 200);
        assert.ok(noAi(api), `api: ${api.headers.get('x-robots-tag')}`);
        assert.ok(api.json().posts.some((p) => /my two cents/.test(p.body_markdown || p.body_html || '')), 'the answer is still whole');
        const feed = await s.call(`/forum/general/${open}/feed.xml`);
        assert.ok(feed.text.includes('my two cents') && noAi(feed), `thread feed: ${feed.headers.get('x-robots-tag')}`);
        assert.ok(!/noindex/.test(feed.headers.get('x-robots-tag')), 'never noindex');
        // The thread lists carry only titles and opening posts: alex's words.
        assert.ok(!noAi(await s.call('/forum/feed.xml')));
        assert.ok(!noAi(await s.call('/forum/general/feed.xml')));
    });

    await check('a thread by a person who said no: the site\'s and its space\'s thread feeds say noai, another space\'s does not', async () => {
        await s.thread(dana, 'Dana asks');
        for (const path of ['/forum/feed.xml', '/forum/general/feed.xml']) {
            const r = await s.call(path);
            assert.ok(r.text.includes('Dana asks') && noAi(r), `${path}: ${r.headers.get('x-robots-tag')}`);
        }
        assert.ok(!noAi(await s.call('/forum/showcase/feed.xml')));
    });

    await check('a crosspost of a thread by a person who said no carries their title and words: noai on it, its feeds, a crosspost of it, and out of /llms-full.txt', async () => {
        const words = 'Dana on help: what do you think?';
        const original = await s.thread(dana, 'Dana on help', 'help');
        const crosspost = async (who, space, slug, to) => {
            const r = await s.call(`/api/v1/spaces/${space}/threads/${slug}/crosspost`, { method: 'POST', who, json: { to } });
            assert.strictEqual(r.status, 201, r.text);
            return r.json().thread.slug;
        };
        const copy = await crosspost(kim, 'help', original, 'off-topic');
        const again = await crosspost(alex, 'off-topic', copy, 'general');
        const paths = [`/forum/off-topic/${copy}`, `/api/v1/spaces/off-topic/threads/${copy}`, `/forum/off-topic/${copy}/feed.xml`, '/forum/off-topic/feed.xml',
            `/forum/general/${again}`, `/api/v1/spaces/general/threads/${again}`, `/forum/general/${again}/feed.xml`];
        for (const path of paths) {
            const r = await s.call(path);
            assert.strictEqual(r.status, 200, `${path}: ${r.text}`);
            assert.ok(r.text.includes('Dana on help'), `${path}: carries dana's title`);
            assert.ok(noAi(r), `${path}: ${r.headers.get('x-robots-tag')}`);
        }
        const full = await s.call('/llms-full.txt');
        assert.ok(!full.text.includes(words), 'dana\'s words are not in the dataset through a crosspost');
        assert.ok(full.text.includes('Everybody on: what do you think?'), 'the others still are');
        // The original deleted: the copies keep its words, so they keep the answer.
        const del = await s.call(`/api/v1/spaces/help/threads/${original}`, { method: 'DELETE', who: dana, json: {} });
        assert.ok(del.status < 300, del.text);
        for (const path of [`/api/v1/spaces/off-topic/threads/${copy}`, `/forum/general/${again}/feed.xml`]) assert.ok(noAi(await s.call(path)), `${path} after the original was deleted`);
        assert.ok(!(await s.call('/llms-full.txt')).text.includes(words));
    });

    await check('a crosspost chain too long to read: that thread is a no and left out of /llms-full.txt, which still answers with the rest', async () => {
        // 101 crossposts, each of the one before, between two spaces (the daily limit only slows people down); the last one's
        // chain is longer than forum.crosspostAuthors reads.
        const store = require('../server/forum/store');
        const spaceId = async (slug) => (await s.t.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug)).id;
        const spaces = [await spaceId('help'), await spaceId('off-topic')];
        let { thread: prev } = await store.createThread(s.t.db, { space_id: spaces[0], title: 'Chain root', author_subject: alex.subject_id, body_markdown: 'chain link 0' });
        for (let i = 1; i <= 101; i++) {
            ({ thread: prev } = await store.createThread(s.t.db, { space_id: spaces[i % 2], title: 'Chain root', author_subject: kim.subject_id, body_markdown: `chain link ${i} end`, crosspost_of: prev.id }));
        }
        await s.thread(alex, 'After the chain');
        const full = await s.call('/llms-full.txt');
        assert.strictEqual(full.status, 200, full.text.slice(0, 300));
        assert.ok(full.text.includes('After the chain: what do you think?'), 'a thread nobody doubts is still in the dataset');
        assert.ok(full.text.includes('chain link 100 end'), 'a chain that could be read is still in the dataset');
        assert.ok(!full.text.includes('chain link 101 end'), 'the one that could not be read is left out');
        const last = await s.call(`/api/v1/spaces/off-topic/threads/${prev.slug}`);
        assert.strictEqual(last.status, 200, last.text);
        assert.ok(noAi(last), 'and its own answer says noai');
    });

    // A lookup held open until the test lets it go: `at` resolves once it is reached, `release` lets it (and every later
    // call) through and puts the original back.
    const hold = (obj, name) => {
        const orig = obj[name];
        let reached, open;
        const at = new Promise((r) => { reached = r; });
        const gate = new Promise((r) => { open = r; });
        obj[name] = async (...a) => { reached(); await gate; return orig.apply(obj, a); };
        return { at, release: () => { obj[name] = orig; open(); } };
    };
    // A person says no while a request is under way: Network answers the new revision, and its event arrives.
    const optOut = async (who, revision = 2) => {
        s.t.network.aiTraining.people.set(who.subject_id, { use: false, revision });
        await s.turnOff(who.subject_id, revision);
    };
    const crosspostOf = async (who, space, slug, to) => {
        const r = await s.call(`/api/v1/spaces/${space}/threads/${slug}/crosspost`, { method: 'POST', who, json: { to } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().thread.slug;
    };

    await check('opt-out-during-paste-read: the original\'s author says no while /llms-full.txt reads the pastes: the original and its copy are left out, the rest stays', async () => {
        const opal = s.person('opal'), quinn = s.person('quinn');
        const words = 'Opal on help: what do you think?';
        const original = await s.thread(opal, 'Opal on help', 'help');
        await crosspostOf(quinn, 'help', original, 'off-topic');
        await s.thread(alex, 'Unrelated during the hold');
        const source = require('../server/pastes/source');
        // Nobody changes their mind: the original and its copy are both in.
        let h = hold(source, 'publicForDiscovery');
        let pending = s.call('/llms-full.txt');
        await h.at;
        h.release();
        let full = await pending;
        assert.strictEqual(full.status, 200, full.text.slice(0, 300));
        assert.ok(full.text.split(words).length - 1 >= 2, 'with everybody on, the original and the copy are both in');
        // The original's author says no while the pastes are being read, after the threads were listed.
        h = hold(source, 'publicForDiscovery');
        pending = s.call('/llms-full.txt');
        await h.at;
        await optOut(opal);
        h.release();
        full = await pending;
        assert.strictEqual(full.status, 200, full.text.slice(0, 300));
        assert.ok(!full.text.includes(words), 'neither the original nor the copy goes into the dataset');
        assert.ok(full.text.includes('Unrelated during the hold: what do you think?'), 'a thread nobody doubts stays');
        assert.ok(full.text.includes('kim wrote this'), 'a paste nobody doubts stays');
    });

    await check('opt-out-during-achievement: the original\'s author says no while the crosspost\'s page checks its achievement: noai, noimageai', async () => {
        const pia = s.person('pia'), rob = s.person('rob');
        const original = await s.thread(pia, 'Pia on help', 'help');
        const copy = await crosspostOf(rob, 'help', original, 'off-topic');
        const forum = s.t.app.locals.forum;
        // Nobody changes their mind: no training restriction.
        let h = hold(forum, 'achievement');
        let pending = s.call(`/forum/off-topic/${copy}`);
        await h.at;
        h.release();
        let page = await pending;
        assert.strictEqual(page.status, 200, page.text.slice(0, 300));
        assert.ok(page.text.includes('Pia on help'));
        assert.ok(!noAi(page), `unchanged yes: ${page.headers.get('x-robots-tag')}`);
        // The original's author says no during the achievement check.
        h = hold(forum, 'achievement');
        pending = s.call(`/forum/off-topic/${copy}`);
        await h.at;
        await optOut(pia);
        h.release();
        page = await pending;
        assert.strictEqual(page.status, 200, page.text.slice(0, 300));
        assert.ok(page.text.includes('Pia on help'), 'the copied words are still on the page');
        assert.ok(noAi(page), `after the opt-out: ${page.headers.get('x-robots-tag')}`);
    });

    await check('a paste\'s owner turns the switch off: the same feed bytes, but the old ETag is no match and noai is sent', async () => {
        await s.turnOff(kim.subject_id, 2);
        for (const path of PASTE_FEEDS) {
            const r = await s.call(path, { headers: { 'if-none-match': etags[path] } });
            assert.strictEqual(r.status, 200, `${path}: a cache must not keep the old header by a 304`);
            assert.ok(noAi(r), `${path}: ${r.headers.get('x-robots-tag')}`);
        }
    });

    await check('a paste by a person who said no: /feed.xml, /feed.atom and /feed.json say noai, with a new ETag', async () => {
        await s.paste(dana, 'dana wrote this');
        for (const path of PASTE_FEEDS) {
            const r = await s.call(path, { headers: { 'if-none-match': etags[path] } });
            assert.strictEqual(r.status, 200, `${path}: the old ETag is not a match any more`);
            assert.ok(r.text.includes('dana wrote this'), path);
            assert.ok(noAi(r), `${path}: ${r.headers.get('x-robots-tag')}`);
            assert.ok(!r.text.includes(dana.subject_id), `${path}: the owner's id is not printed`);
            const again = await s.call(path, { headers: { 'if-none-match': r.headers.get('etag') } });
            assert.strictEqual(again.status, 304);
            assert.ok(noAi(again), `${path}: the 304 says it too`);
        }
    });

    await check('Network not answering for a new person is a no on the thread JSON and the feeds', async () => {
        const eve = s.person('eve');
        s.t.network.aiTraining.down = true;
        try {
            const slug = await s.thread(eve, 'Eve asks', 'showcase');
            const api = await s.call(`/api/v1/spaces/showcase/threads/${slug}`);
            assert.strictEqual(api.status, 200, 'still answered');
            assert.ok(noAi(api));
            assert.ok(noAi(await s.call('/forum/showcase/feed.xml')));
        } finally { s.t.network.aiTraining.down = false; }
    });
    await s.t.close();

    s = await start({ COMMUNITY_AI_TRAINING: '' });
    await check('switch off (the default): nothing is asked, a person who said no changes no header', async () => {
        const lee = s.person('lee');
        s.t.network.aiTraining.people.set(lee.subject_id, { use: false, revision: 1 });
        const slug = await s.thread(lee, 'Lee asks');
        await s.paste(lee, 'lee wrote this');
        for (const path of [`/api/v1/spaces/general/threads/${slug}`, '/forum/feed.xml', '/forum/general/feed.xml', `/forum/general/${slug}/feed.xml`, ...PASTE_FEEDS]) {
            const r = await s.call(path);
            assert.strictEqual(r.status, 200, path);
            assert.strictEqual(r.headers.get('x-robots-tag'), null, path);
        }
        assert.deepStrictEqual(s.t.network.aiTraining.checks, []);
    });
    await s.t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
