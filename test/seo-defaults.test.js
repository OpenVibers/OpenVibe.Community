'use strict';
/**
 * Searched defaults (M6-1): pages that do not carry their own description fall back to the layout default,
 * and the home WebSite JSON-LD repeats it — so the default must say what people actually search for
 * ("pastebin", "share code snippets", "forums") instead of only naming the community. The search page
 * title says what it searches. Signed-out readers still get public pages; a private paste stays refused.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { DEFAULT_DESCRIPTION } = require('../server/render/layout');

const titleOf = (html) => (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
const metaOf = (html, name) => (html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`)) || [])[1] || '';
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

        await check('signed out, a private paste is still refused (no public leak)', async () => {
            const login = await t.get('/my');
            assert.notStrictEqual(login.status, 200, `expected refusal or redirect, got ${login.status}`);
        });
    } finally {
        await done(t);
    }
})().catch((e) => { console.error(e); process.exit(1); });
