'use strict';
// Mount only the actual refused reply form and local styles. No app, requests, or submission.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { fixture, typed } = require('./forum-refused-keeps-pastes.test');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('forum reply paste field: skipped (no Chrome)'); process.exit(0);
}
const css = ['theme-loader.css', 'kit.css', 'ov-composer.css'].map((f) => fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/browser-harness')), f), 'utf8')).join('\n')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'public/css/community.css'), 'utf8');

(async () => {
    const browser = await h.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
    try {
        for (const style of ['forum', 'feed']) {
            const { form } = await fixture(style, typed);
            for (const width of [390, 1280]) for (const name of ['paper', 'vibe']) {
                const theme = BUILTIN_THEMES.find((t) => t.id === name);
                const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v};`).join('');
                const html = `<!doctype html><html data-ov-motion="off" data-theme-mode="${theme.mode}"><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'"><style>${css}
:root{--color-scheme:${theme.mode};${vars}}</style></head><body><main class="page">${form.outerHTML}</main></body></html>`;
                const context = await browser.newContext(), page = await h.openPage(browser, context, { width, height: 900 });
                await page.goto(`data:text/html;base64,${Buffer.from(html).toString('base64')}`);
                const got = await page.evaluate(`(() => { const i = document.querySelector('[name=pastes]'), b = document.querySelector('#reply button[type=submit]'), r = i.getBoundingClientRect(), br = b.getBoundingClientRect(); return { value: i.value, scroll: document.documentElement.scrollWidth, x: r.x + r.width / 2, y: r.y + r.height / 2, field: r.height, button: br.height, inside: r.left >= 0 && r.right <= innerWidth + 1 && br.right <= innerWidth + 1 }; })()`);
                assert.equal(got.value, typed, `${style} ${width} ${name}: visible value`);
                assert.ok(got.inside && got.scroll <= width + 1, `${style} ${width} ${name}: fit`);
                assert.ok(got.field >= 44 && got.button >= 44, `${style} ${width} ${name}: 44px controls`);
                await page.evaluate(`document.querySelector('[name=body]').focus()`);
                const tab = async () => { await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }); await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }); };
                await tab(); assert.equal(await page.evaluate('document.activeElement.name'), 'pastes');
                await tab(); assert.equal(await page.evaluate('document.activeElement.type'), 'submit');
                await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: got.x, y: got.y }] });
                await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                await h.eventually(async () => assert.equal(await page.evaluate('document.activeElement.name'), 'pastes'));
                await page.send('Input.insertText', { text: ' edited' });
                assert.ok(await page.evaluate(`document.querySelector('[name=pastes]').value.includes(' edited')`), 'the returned field is editable');
                console.log(`${style} ${width} ${name}: visible, keyboard, touch, edit, no overflow; heights field=${got.field} reply=${got.button}`);
                await page.close(); await context.dispose();
            }
        }
    } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
