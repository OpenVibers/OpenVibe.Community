'use strict';
/**
 * Searched defaults (M6-1): pages that do not carry their own description fall back to the layout default,
 * and the home WebSite JSON-LD repeats it — so the default must say what people actually search for
 * ("pastebin", "share code snippets", "forums") instead of only naming the community. The search page
 * title says what it searches. Signed-out readers still get public pages; a private paste stays refused.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { DEFAULT_DESCRIPTION, renderPage } = require('../server/render/layout');

const unesc = (s) => (s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => unesc((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => unesc((html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`)) || [])[1] || '');
const propOf = (html, prop) => unesc((html.match(new RegExp(`<meta property="${prop}" content="([^"]*)"`)) || [])[1] || '');
const ldOf = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1].replace(/\\u003c/g, '<')));

(async () => {
    const t = await boot();
    try {
        await check('the default description carries the searched words and fits 160 characters', async () => {
            assert.ok(/pastebin/i.test(DEFAULT_DESCRIPTION), DEFAULT_DESCRIPTION);
            assert.ok(/code snippets/i.test(DEFAULT_DESCRIPTION), DEFAULT_DESCRIPTION);
            assert.ok(/forum/i.test(DEFAULT_DESCRIPTION), DEFAULT_DESCRIPTION);
            assert.ok(DEFAULT_DESCRIPTION.length <= 160, `${DEFAULT_DESCRIPTION.length} chars`);
        });

        await check('home WebSite JSON-LD repeats the searched default description', async () => {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            const site = ldOf(r.text).find((x) => x['@type'] === 'WebSite');
            assert.ok(site && /pastebin/i.test(site.description || ''), JSON.stringify(site && site.description));
            assert.ok(site.potentialAction && site.potentialAction['@type'] === 'SearchAction', 'SearchAction stays');
        });

        await check('search page title and description name pastes and forum threads', async () => {
            const r = await t.get('/search');
            assert.strictEqual(r.status, 200);
            assert.ok(titleOf(r.text).includes('Search Pastes'), titleOf(r.text));
            assert.ok(/forum thread/i.test(metaOf(r.text, 'description')), metaOf(r.text, 'description'));
        });

        // The fallback title is a stated change: exercise an UNTITLED render
        // across HTML, Open Graph and Twitter (not just served pages, which
        // carry explicit titles), and verify explicit titles still win.
        await check('an untitled render uses the fallback title in HTML, OG and Twitter', async () => {
            const html = renderPage({ canonicalPath: '/untitled-probe' });
            assert.ok(titleOf(html).startsWith('Free Pastebin & Community Forums'), titleOf(html));
            assert.ok(propOf(html, 'og:title').startsWith('Free Pastebin & Community Forums'), propOf(html, 'og:title'));
            assert.ok(metaOf(html, 'twitter:title').startsWith('Free Pastebin & Community Forums'), metaOf(html, 'twitter:title'));
            assert.strictEqual(metaOf(html, 'description'), DEFAULT_DESCRIPTION, 'untitled render keeps the searched default description');
        });

        await check('an explicit title still wins in HTML, OG and Twitter', async () => {
            const html = renderPage({ title: 'My Page', canonicalPath: '/explicit-probe' });
            assert.ok(titleOf(html).startsWith('My Page'), titleOf(html));
            assert.ok(propOf(html, 'og:title').startsWith('My Page'), propOf(html, 'og:title'));
            assert.ok(metaOf(html, 'twitter:title').startsWith('My Page'), metaOf(html, 'twitter:title'));
            assert.ok(!titleOf(html).includes('Free Pastebin'), `fallback must not leak into explicit titles: ${titleOf(html)}`);
            assert.ok(!propOf(html, 'og:title').includes('Free Pastebin'), 'fallback must not leak into og:title');
        });

        await check('signed out, the account page still requires auth', async () => {
            const login = await t.get('/my');
            assert.notStrictEqual(login.status, 200, `expected refusal or redirect, got ${login.status}`);
        });

        await check('signed out, an actual private paste is refused (no public leak)', async () => {
            const { slug } = await t.app.locals.pastes.createText(
                { kind: 'user', subject: 'usr_' + 'A'.repeat(26), origin: 'user' },
                { content: 'seo-private-secret-body', visibility: 'private' });
            const page = await t.get(`/p/${slug}`);
            assert.notStrictEqual(page.status, 200, `private paste page served signed-out: ${page.status}`);
            assert.ok(!page.text.includes('seo-private-secret-body'), 'private paste body leaked signed-out');
        });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
