'use strict';
/**
 * "Use my public posts for AI training" (OpenVibe.Network) on thread pages and /llms-full.txt, through
 * openvibe-sdk/ai-training (server/identity/ai-training.js), with COMMUNITY_AI_TRAINING on:
 *   - everybody on: the thread page is what it was (no noai anywhere);
 *   - one replier off (from Network's check, or from network.ai_training.changed): the page says noai, noimageai in its
 *     robots meta and X-Robots-Tag, and stays indexable and in the sitemap; a late or repeated event changes nothing;
 *   - their thread leaves /llms-full.txt; Network not answering says no (the page) and leaves everybody out (llms-full).
 * With the switch off (the default) nothing is asked, nothing changes, the event is ignored and not subscribed.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/app');

const SECRET = `whsec_${'ab'.repeat(32)}`;
const LIMITS = { forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } };

const robotsMeta = (html) => (/<meta name="robots" content="([^"]*)">/.exec(html) || [])[1];
const saysNoAi = (r) => /noai, noimageai/.test(robotsMeta(r.text) || '') && /noai, noimageai/.test(r.headers.get('x-robots-tag') || '');

async function start(env) {
    process.env.COMMUNITY_EVENTS_SECRET = SECRET;
    const t = await boot({ authority: 'community', appOpts: LIMITS, env });
    const net = t.network;
    let n = 20;
    const person = (username) => {
        const u = net.addUser({ network_user_id: n++, username, display_name: username });
        return { ...u, jwt: net.sign({ id: u.network_user_id, subject_id: u.subject_id, username, display_name: username, role: 'user' }) };
    };
    const call = (path, { method = 'GET', who, json } = {}) => t.get(path, {
        method, headers: json ? { 'content-type': 'application/json' } : {}, body: json ? JSON.stringify(json) : undefined,
        cookies: who ? [`ov_token=${who.jwt}`] : [],
    });
    const thread = async (who, title, space = 'general') => {
        const r = await call(`/api/v1/spaces/${space}/threads`, { method: 'POST', who, json: { title, body: `${title}: what do you think?` } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().thread.slug;
    };
    const reply = async (who, slug, body, { space = 'general', pastes } = {}) => {
        const r = await call(`/api/v1/spaces/${space}/threads/${slug}/posts`, { method: 'POST', who, json: { body, ...(pastes ? { pastes } : {}) } });
        assert.strictEqual(r.status, 201, r.text);
    };
    const deliver = (event) => {
        const body = JSON.stringify({ event, seq: 1 });
        return fetch(`${t.base}/internal/events`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } })
            .then(async (r) => ({ status: r.status, json: await r.json() }));
    };
    const changed = (subject, use, revision) => ({
        event_id: ids.newId('event'), event_type: 'network.ai_training.changed', version: 1, source: 'network', visibility: 'internal',
        timestamp: new Date().toISOString(), actor: { type: 'user', id: subject }, subject: { type: 'user', id: subject },
        payload: { subject_id: subject, revision, use_for_training: use },
    });
    return { t, net, person, call, thread, reply, deliver, changed };
}

(async () => {
    let s = await start({ COMMUNITY_AI_TRAINING: '1' });
    const alex = s.person('alex'), sam = s.person('sam'), kim = s.person('kim'), dana = s.person('dana');
    const open = await s.thread(alex, 'Everybody on');
    await s.reply(kim, open, 'agreed');

    await check('everybody on: the thread page says nothing about AI training, as before', async () => {
        const r = await s.call(`/forum/general/${open}`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(robotsMeta(r.text), 'index,follow');
        assert.strictEqual(r.headers.get('x-robots-tag'), null);
        assert.ok(s.net.aiTraining.checks.flat().includes(alex.subject_id), 'Network was asked about the author');
    });

    await check('one replier who said no (Network\'s answer) makes the page say noai; it stays indexable', async () => {
        s.net.aiTraining.people.set(dana.subject_id, { use: false, revision: 1 });
        await s.reply(dana, open, 'my two cents');
        const r = await s.call(`/forum/general/${open}`);
        assert.ok(saysNoAi(r), `${robotsMeta(r.text)} / ${r.headers.get('x-robots-tag')}`);
        assert.strictEqual(robotsMeta(r.text), 'index, follow, noai, noimageai', 'still index, follow');
        assert.ok(!/noindex/.test(r.headers.get('x-robots-tag')), 'never noindex');
        const map = await s.call('/sitemap.xml');
        assert.ok(map.text.includes(`/forum/general/${open}`), 'still in the sitemap');
    });

    await check('the feed-style thread page says it too; so does a page showing the paste of a person who said no', async () => {
        const feed = await s.thread(alex, 'Showcase item', 'showcase');   // General is forum style, Showcase feed style
        assert.strictEqual(robotsMeta((await s.call(`/forum/showcase/${feed}`)).text), 'index,follow');
        await s.reply(dana, feed, 'nice', { space: 'showcase' });
        assert.ok(saysNoAi(await s.call(`/forum/showcase/${feed}`)));
        const quiet = await s.thread(alex, 'Pastes here');
        const paste = (await s.call('/api/pastes', { method: 'POST', who: dana, json: { content: 'dana wrote this' } })).json().slug;
        await s.call('/api/pastes', { method: 'POST', who: kim, json: { content: 'kim wrote this' } });
        assert.strictEqual(robotsMeta((await s.call(`/forum/general/${quiet}`)).text), 'index,follow');
        await s.reply(kim, quiet, 'look at this', { pastes: paste });
        const r = await s.call(`/forum/general/${quiet}`);
        assert.ok(r.text.includes('dana wrote this'), 'the paste is shown');
        assert.ok(saysNoAi(r), 'its owner said no');
    });

    let samThread;
    await check('network.ai_training.changed turns a known person off at once; a late or repeated event changes nothing', async () => {
        samThread = await s.thread(sam, 'Sam asks');
        assert.strictEqual(robotsMeta((await s.call(`/forum/general/${samThread}`)).text), 'index,follow', 'sam is on, read from Network');
        s.net.aiTraining.people.set(sam.subject_id, { use: false, revision: 2 });
        const off = s.changed(sam.subject_id, false, 2);
        assert.strictEqual((await s.deliver(off)).json.outcome, 'ai_training:applied');
        assert.strictEqual((await s.deliver(off)).json.duplicate, true);
        assert.ok(saysNoAi(await s.call(`/forum/general/${samThread}`)), 'the event is used before the recheck');
        assert.strictEqual((await s.deliver(s.changed(sam.subject_id, true, 1))).json.outcome, 'ai_training:stale');
        assert.ok(saysNoAi(await s.call(`/forum/general/${samThread}`)), 'an older "on" does not bring it back');
        const other = { ...s.changed(sam.subject_id, true, 9), source: 'live' };
        assert.strictEqual((await s.deliver(other)).json.outcome, 'ignored:source');
    });

    await check('/llms-full.txt leaves out the thread of a person who said no, and keeps the others', async () => {
        const full = (await s.call('/llms-full.txt')).text;
        assert.ok(full.includes('Everybody on (General)'), 'alex\'s thread is in');
        assert.ok(!full.includes('Sam asks'), 'sam\'s thread is out');
        assert.ok(full.includes('kim wrote this') && !full.includes('dana wrote this'), 'kim\'s paste is in, dana\'s is out');
    });

    await check('Network not answering says no for someone it never answered for: their page says noai, llms-full leaves them out', async () => {
        const eve = s.person('eve');
        const slug = await s.thread(eve, 'Eve asks');
        s.net.aiTraining.down = true;
        const r = await s.call(`/forum/general/${slug}`);
        assert.strictEqual(r.status, 200, 'the page is still served');
        assert.ok(saysNoAi(r));
        const full = (await s.call('/llms-full.txt')).text;
        assert.ok(!full.includes('Eve asks'), 'nobody goes in unread');
        // openvibe-sdk/ai-training: a failed read keeps the answers it already had, so alex (read a moment ago) stays in.
        assert.ok(full.includes('Everybody on (General)'));
        s.net.aiTraining.down = false;
    });
    await check('a lookup of who is on the page that fails is a no, never "nobody"', async () => {
        const { pageTraining } = require('../server/identity/ai-training');
        const reader = { filter: async (list) => list };
        assert.deepStrictEqual(await pageTraining(reader, async () => { throw new Error('db down'); }), { train: false });
        assert.deepStrictEqual(await pageTraining({ filter: async () => { throw new Error('boom'); } }, async () => [alex.subject_id]), { train: false });
        assert.deepStrictEqual(await pageTraining(reader, async () => [alex.subject_id, alex.subject_id]), { train: true });
        assert.deepStrictEqual(await pageTraining(null, async () => [alex.subject_id]), {}, 'switch off: the default stays');
    });
    await s.t.close();

    s = await start({ COMMUNITY_AI_TRAINING: '' });
    await check('switch off (the default): nothing is asked, a person who said no changes nothing, the event is ignored', async () => {
        const lee = s.person('lee');
        s.net.aiTraining.people.set(lee.subject_id, { use: false, revision: 1 });
        const slug = await s.thread(lee, 'Lee asks');
        const r = await s.call(`/forum/general/${slug}`);
        assert.strictEqual(robotsMeta(r.text), 'index,follow');
        assert.strictEqual(r.headers.get('x-robots-tag'), null);
        assert.ok((await s.call('/llms-full.txt')).text.includes('Lee asks'));
        assert.deepStrictEqual(s.net.aiTraining.checks, []);
        assert.strictEqual((await s.deliver(s.changed(lee.subject_id, false, 1))).json.outcome, 'ignored:off');
        const consumer = require('../server/pulse/consumer');
        assert.ok(!consumer.TOPICS.includes(consumer.AI_TRAINING_TOPIC), 'not subscribed while off');
    });
    await s.t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
