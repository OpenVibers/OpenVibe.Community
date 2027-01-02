'use strict';
/** A refused reply must return the typed paste field, just like the new-topic form.
 * Drive the two real HTML reply renderers from the registered reply handler with only
 * an in-memory validation refusal and a synthetic thread. No service or paste lookups.
 */
const assert = require('node:assert/strict');
const { parseHTML } = require('linkedom');
const { createForumRoutes } = require('../server/forum/routes');
const { ApiError } = require('../server/http/v1');

const typed = 'https://openvibe.community/p/sample-one  sample-two & "notes"';
const draft = '   ';
const cases = [typed, '', 'x'.repeat(399), 'x'.repeat(400), 'x'.repeat(401)];

async function fixture(style, pastes, method = 'post') {
    const space = { slug: 'example', name: 'Example', style, visibility: 'public', votes: false };
    const thread = { id: 1, slug: 'a-topic', title: 'A topic', reply_count: 0, views: 0, score: 0 };
    const viewer = { can_reply: true };
    const user = { display_name: 'Example reader' };
    const sends = [];
    const forum = {
        async reply(_viewer, _space, _slug, fields) {
            sends.push(fields);
            throw new ApiError(400, 'post.empty', 'Write something or add a picture.');
        },
        async getThread(_viewer, _space, _slug, { page } = {}) {
            return { space, thread, posts: [], page: Number(page) || 1, pages: 2, viewer, per_page: 50 };
        },
        async recordView() { return false; },
        async keptUploads() { return []; },
        async followState() { return null; },
        attachmentsEnabled() { return false; },
        async achievement() { return null; },
    };
    const router = createForumRoutes({ forum, viewers: { middleware: () => () => {} }, config: { baseUrl: 'https://openvibe.community' } });
    const routePath = `/forum/:space/:slug${method === 'post' ? '/reply' : ''}`;
    const route = router.stack.find(({ route }) => route?.path === routePath && route.methods[method]).route;
    const req = { viewer, user, params: { space: space.slug, slug: thread.slug }, query: method === 'get' ? { page: '2' } : {}, body: { body: draft, pastes }, originalUrl: '/forum/example/a-topic/reply' };
    let html = '', status = 0;
    const res = { set() { return this; }, type() { return this; }, status(n) { status = n; return this; }, send(x) { html = x; return this; } };
    // The handler sees an already-parsed invented form; only the validation and render steps are tested.
    await route.stack.at(-1).handle(req, res, (e) => { throw e; });
    const { document } = parseHTML(html);
    const form = document.querySelector('#reply');
    assert.ok(form, `${style}: last-page reply form`);
    return { form, req, sends, status };
}

module.exports = { fixture, typed };

if (require.main === module) (async () => {
    for (const style of ['forum', 'feed']) {
        for (const input of cases) {
            const { form, req, sends, status } = await fixture(style, input);
            const wanted = input.slice(0, 400);
            assert.equal(status, 400);
            assert.equal(req.query.page, '2');
            assert.equal(sends[0].pastes, wanted || undefined, 'the refused send had the same bounded text');
            assert.equal(form.querySelector('textarea[name="body"]').textContent, draft);
            assert.equal(form.querySelector('input[name="pastes"]').getAttribute('value'), wanted, `${style}: the refused reply keeps exactly what was typed`);
            assert.ok(form.querySelector('[role="alert"]').textContent.includes('Write something'));
        }
        const fresh = await fixture(style, undefined, 'get');
        assert.equal(fresh.status, 200);
        assert.equal(fresh.sends.length, 0);
        assert.equal(fresh.form.querySelector('input[name="pastes"]').getAttribute('value'), '', 'a new reply is empty');
    }
    console.log('forum refused reply: board and feed keep typed paste fields, 399/400/401 and empty; fresh replies are blank');
})().catch((err) => { console.error(err); process.exitCode = 1; });
