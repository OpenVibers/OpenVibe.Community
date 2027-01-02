'use strict';
// New paste's real form wiring and Shared picker, with invented local file labels.
// The submission boundary records the selected File's name/size in memory only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('removing-old-picture-keeps-current-chrome: skipped (no Chrome)'); process.exit(0);
}
const shared = path.dirname(require.resolve('openvibe-shared/browser-harness'));
const css = ['kit.css', 'ov-upload.css'].map(f => fs.readFileSync(path.join(shared, f), 'utf8')).join('\n') +
    fs.readFileSync(path.join(__dirname, '..', 'public/css/community.css'), 'utf8');
const picker = fs.readFileSync(path.join(shared, 'ov-upload.js'), 'utf8');
const community = fs.readFileSync(path.join(__dirname, '..', 'public/js/community.js'), 'utf8');
function fixture(theme) {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return '<!doctype html><html data-ov-motion="off" style="' + vars + '"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; form-action \'none\'">' +
        '<style>' + css + '</style></head><body><main><form class="paste-form" data-new-paste>' +
        '<button type="button" class="tab" data-tab="text">Text or code</button><button type="button" class="tab" data-tab="image">Screenshot</button>' +
        '<input name="title"><div class="field"><select name="language"><option value="text">Text</option></select></div>' +
        '<select name="visibility"><option value="public">Public</option></select><div data-pane="text"><textarea name="content"></textarea></div>' +
        '<div data-pane="image" hidden><div data-screenshot-upload></div><p data-screenshot-status role="status"></p><textarea name="description"></textarea></div>' +
        '<input type="checkbox" name="burn_after_read"><input type="checkbox" name="is_nsfw"><p data-status></p><button type="submit">Create paste</button></form></main>' +
        '<script>window.records=[]; window.fetch=()=>Promise.reject(Error("Offline fixture")); window.XMLHttpRequest=class {' +
        'constructor(){this.upload={}} open(){} send(fd){const f=fd.get("screenshot");records.push([f.name,f.size,fd.has("keep_both")])}};</script>' +
        '<script>' + picker + '</script><script>' + community + '</script></body></html>';
}
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    let cases = 0;
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) for (const kind of ['old', 'same-name', 'current']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 844, block: ['http://*', 'https://*'] });
            const label = width + ' ' + theme + ' ' + kind;
            try {
                await page.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390, maxTouchPoints: 1 });
                await page.goto('data:text/html;base64,' + Buffer.from(fixture(theme)).toString('base64'));
                await page.evaluate(`(() => {
                    const input=document.querySelector('.ov-upload__input');
                    const pick=(name,words)=>{const dt=new DataTransfer();dt.items.add(new File([words],name,{type:'image/png'}));input.files=dt.files;input.dispatchEvent(new Event('change'))};
                    pick('picture-a.png','A');pick(${JSON.stringify(kind === 'same-name' ? 'picture-a.png' : 'picture-b.png')},'BB');
                })()`);
                assert.equal(await page.evaluate('document.querySelectorAll(".ov-upload__remove").length'), 2, label + ' two picker rows');
                const index = kind === 'current' ? 1 : 0;
                const pos = await page.evaluate(`(() => {const b=document.querySelectorAll('.ov-upload__remove')[${index}];b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
                if (width === 390) {
                    await page.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[pos]});
                    await page.send('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
                } else {
                    await page.evaluate(`document.querySelectorAll('.ov-upload__remove')[${index}].focus()`);
                    await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});
                    await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                }
                assert.equal(await page.evaluate('document.querySelectorAll(".ov-upload__remove").length'), 1, label + ' only one row removed');
                await page.evaluate('document.querySelector("button[type=submit]").click()');
                const result = await page.evaluate('({records,status:document.querySelector("[data-screenshot-status]").textContent})');
                if (kind === 'current') {
                    assert.deepEqual(result.records, [], label + ' current removal clears selection');
                    assert.equal(result.status, 'Choose an image first.', label);
                } else {
                    assert.deepEqual(result.records, [[kind === 'same-name' ? 'picture-a.png' : 'picture-b.png', 2, false]], label + ' old removal retains the current File');
                    assert.equal(result.status, 'Uploading your image…', label);
                }
                cases++;
            } finally { await page.close(); await context.dispose(); }
        }
    } finally { await browser.close(); }
    assert.equal(cases, 12);
    console.log('removing-old-picture-keeps-current-chrome: 12 offline picker cases passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
