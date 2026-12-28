'use strict';
// A response must already contain the finished shared bar and its icons before any script runs.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    await check('served pages have a finished bar and drawn icons before JavaScript', async () => {
        for (const [path, as] of [['/', null], ['/pastes', null]]) {
            const r = await t.get(path, as ? { as } : undefined);
            assert.equal(r.status, 200, path);
            const nav = /<nav class="openvibe-navbar[^\"]*"[^>]*data-ov-hydrate="[^"]+"[^>]*>([\s\S]*?)<\/nav>/.exec(r.text);
            assert.ok(nav, `${path}: server bar can hydrate`);
            assert.match(nav[1], /class="ov-mark[^\"]*"[^>]*><svg/, `${path}: mark is inline`);
            assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/, `${path}: menu icon is inline`);
            assert.match(nav[1], /class="openvibe-navbar-links"[\s\S]*?<svg/, `${path}: link icons are inline`);
            assert.doesNotMatch(r.text, /<i\b(?=[^>]*data-ov-(?:icon|brand)=)[^>]*>\s*<\/i>/, `${path}: no empty page icon`);

        }
    });
    await t.close();
    done();
})().catch(error => { console.error(error); process.exitCode = 1; });
