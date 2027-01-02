'use strict';
// Real printed screenshot card/detail markup, local assets and fictional image bytes only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { SHARED } = require('./helpers/finished-first-paint');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const h = require('openvibe-shared/browser-harness');
const { pastePage, browsePage } = require('../server/render/pages');
const { screenshotVersionFor } = require('../server/pastes/screenshot-version');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome unavailable');
    console.log('screenshot-page-version-chrome: skipped (no Chrome)'); process.exit(0);
}
const row = { slug: 'fixture-picture-11', canonical_slug: 'fixture-picture-11', title: 'Fixture Picture', type: 'screenshot',
    language: 'text', visibility: 'public', content: 'An invented picture', created_at: '2026-12-30T00:00:00Z',
    screenshot_url: '/p/fixture-picture-11/screenshot', media_ref: 'med_00000000000000000000000001' };
const { media_ref: ref, ...fields } = row;
const paste = { ...fields, ...screenshotVersionFor(row) };
const pub = path.resolve(__dirname, '../public');
const seen = [];
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === row.screenshot_url) {
        seen.push(u.search);
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#4997cc"/></svg>');
    }
    const match = /^\/(shared|css|assets)\/([a-zA-Z0-9_./-]+\.(?:css|woff2|svg))$/.exec(u.pathname);
    if (match) {
        const dir = match[1] === 'shared' ? SHARED : path.join(pub, match[1]), file = path.resolve(dir, match[2]);
        if (file.startsWith(dir + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
            res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : file.endsWith('.woff2') ? 'font/woff2' : 'image/svg+xml' });
            return res.end(fs.readFileSync(file));
        }
    }
    if (!['/detail', '/browse'].includes(u.pathname)) { res.writeHead(404); return res.end(); }
    const theme = BUILTIN_THEMES.find(t => t.slug === u.searchParams.get('theme'));
    const vars = Object.entries(theme.variables).map(([k,v]) => k+':'+v).join(';');
    const html = (u.pathname === '/detail' ? pastePage({ paste, related: [], user: null }) :
        browsePage({ pastes:[paste], total:1, page:1, pages:1, q:'', sort:'new', lang:'', type:'images' }, []))
        .replace('<html ', '<html data-theme="' + theme.slug + '" data-theme-mode="' + theme.mode + '" data-ov-motion="off" ')
        .replace('</head>', '<style>:root{--color-scheme:' + theme.mode + ';color-scheme:' + theme.mode + ';' + vars + '}</style></head>');
    res.writeHead(200, {'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; script-src 'none'; connect-src 'none'"});
    res.end(html);
});
(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(),'community-shot-')); let browser;
    try {
        await new Promise(ok => server.listen(0,'127.0.0.1',ok));
        const base = 'http://127.0.0.1:' + server.address().port;
        browser = await h.launch({tmpDir,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-proxy-server']});
        for (const route of ['/browse','/detail']) for (const width of [390,1280]) for (const theme of ['paper','vibe']) {
            const context = await browser.newContext(), page = await h.openPage(browser,context,{width,height:844});
            const prior = seen.length;
            await page.goto(base+route+'?theme='+theme,{maxMs:7000});
            const selector = route === '/detail' ? 'figure.shot img' : '.card-shot img';
            await h.eventually(async () => assert.ok(await page.evaluate(`document.querySelector('${selector}').naturalWidth>0`)),{timeout:6000});
            const metrics = await page.evaluate(`(() => {const img=document.querySelector('${selector}');const r=img.getBoundingClientRect();return {src:img.currentSrc,w:r.width,h:r.height,scroll:document.documentElement.scrollWidth};})()`);
            const label = route+' '+width+' '+theme;
            const selected = new URL(metrics.src);
            assert.match(selected.searchParams.get('v') || '', /^[a-f0-9]{24}$/, label);
            assert.ok(seen.slice(prior).includes(selected.search), label+': the browser actually requested it');
            assert.ok(metrics.w>=44 && metrics.h>=44 && metrics.scroll<=width+1, label+': visible screenshot within the viewport '+JSON.stringify(metrics));
            if (route === '/browse') assert.ok(['320','640'].includes(selected.searchParams.get('w')) && selected.searchParams.get('fmt') === 'webp',label);
            else {
                // Preserve the detail image's native link and real keyboard/touch target without navigating away.
                await page.evaluate(`document.querySelector('figure.shot a').scrollIntoView({block:'center'})`);
                const target = await page.evaluate(`(() => {const a=document.querySelector('figure.shot a');const r=a.getBoundingClientRect();a.addEventListener('click',e=>{e.preventDefault();window.fixtureClicked=a.getAttribute('href');});return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
                if (width === 390) {
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:target.x,y:target.y}]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await page.evaluate("document.querySelector('figure.shot a').focus()");
                    await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                    await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                }
                await h.eventually(async () => assert.equal(await page.evaluate('window.fixtureClicked'),row.screenshot_url+selected.search),{timeout:2000});
            }
            console.log(label, selected.search, metrics.w+'×'+metrics.h);
            await context.dispose();
        }
    } finally {
        if(browser) await browser.close();
        await new Promise(ok=>server.close(ok));
        fs.rmSync(tmpDir,{recursive:true,force:true});
    }
})().catch(err=>{console.error(err);process.exitCode=1;});
