'use strict';
// Actual current-row selection and Create's duplicate notice in a static form.
// The picker supplies inert named rows and an immediate duplicate notice: no
// file, hash, request, upload, account, or paste service is involved.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('paste-duplicate-current-row-focus: skipped (no Chrome)');
    process.exit(0);
}
const src = fs.readFileSync(path.join(__dirname, '../public/js/community.js'), 'utf8');
function section(start, end) {
    const a = src.indexOf(start), b = src.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, 'the production UI section exists');
    return src.slice(a, b);
}
const picker = section('      var shotRoot =', '      var LOCK_AUDIENCE =');
const duplicate = section('          if (shotDuplicate && !shotKeepBoth) {', "          sayShot('Uploading your image");
const shared = path.dirname(require.resolve('openvibe-shared/browser-harness'));
const css = ['kit.css', 'ov-upload.css'].map(file => fs.readFileSync(path.join(shared, file), 'utf8')).join('\n');
function fixture(theme) {
    const t = BUILTIN_THEMES.find(x => x.id === theme);
    const vars = Object.entries(t.variables).map(([k,v]) => k+':'+v).join(';');
    const row = name => '<div class="ov-upload__row" id="row'+name+'"><div class="ov-upload__file"><strong>'+name+'</strong></div><div class="ov-upload__duplicate-actions" id="actions'+name+'"><p>You already uploaded this image.</p><a id="open'+name+'" class="ovk-btn ovk-btn--quiet" href="#'+name+'">Open it</a><button type="button" class="ovk-btn ovk-btn--quiet">Use that one</button><button type="button" class="ovk-btn ovk-btn--quiet">Upload again</button></div></div>';
    return '<!doctype html><html data-ov-motion="off" data-theme-mode="'+t.mode+'" style="'+vars+'"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'"><style>'+css+'\n*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg-primary);color:var(--text-primary)}form{max-width:720px;margin:auto}.space{height:900px}</style><form data-subject="fictional"><input name="title"><div class="ov-upload" data-screenshot-upload>'+row('A')+'<div class="space"></div>'+row('B')+'</div><div class="space"></div><p data-screenshot-status role="status"></p><p data-status role="status"></p><button type="submit" class="ovk-btn ovk-btn--primary" id="create">Create</button></form><script>'
        + `const form=document.querySelector('form'), $=(s,r)=>r.querySelector(s), status=form.querySelector('[data-status]');
            const draftChanged=()=>{}, setMode=()=>{};
            let selection, scrolls=[];
            window.OVUpload={picker:(_root,opts)=>{selection=opts.onFile;return {}},preflight:(_f,_lookup,_row,cb)=>{cb.onDuplicate({});return Promise.resolve()}};
            const original=HTMLElement.prototype.scrollIntoView;
            HTMLElement.prototype.scrollIntoView=function(o){scrolls.push(this.id);return original.call(this,o)};
            ${picker}
            form.addEventListener('submit',e=>{e.preventDefault();const btn=document.getElementById('create');${duplicate};throw Error('fixture only handles duplicate notice')});
            window.pickRow=name=>{selection({name:name+'.png'},document.getElementById('row'+name));original.call(document.getElementById('create'),{block:'center',behavior:'instant'});scrolls=[];};
            window.result=()=>({focus:document.activeElement.id,scroll:scrolls.at(-1),notice:status.textContent,overflow:document.documentElement.scrollWidth>innerWidth});
        </script></html>`;
}
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for (const width of [390,1280]) for (const theme of ['paper','vibe']) {
            const context=await browser.newContext(), page=await h.openPage(browser,context,{width,height:844,block:['http://*','https://*']});
            try {
                if(width===390) await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
                await page.goto('data:text/html,'+encodeURIComponent(fixture(theme)),{maxMs:7000});
                // A previous duplicate stays on the form; choosing B puts B's row in charge.
                await page.evaluate("pickRow('A');pickRow('B')");
                const press=async()=>{
                    await page.evaluate("new Promise(r=>setTimeout(r,250))");
                    await h.eventually(async()=>assert.ok(await page.evaluate("(()=>{const e=document.querySelector('#create'),r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()"), 'Create target is visible'));
                    const p=await page.evaluate("(()=>{const r=document.querySelector('#create').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()");
                    if(width===390) {await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[p]});await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
                    else {await page.evaluate("document.querySelector('#create').focus()");await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});}
                };
                await press();
                const b=await page.evaluate('result()');
                assert.deepEqual([b.focus,b.scroll],['openB','actionsB'],width+'/'+theme+': Create focuses and scrolls the selected B duplicate');
                assert.match(b.notice,/already uploaded/);assert.equal(b.overflow,false);
                await h.eventually(async()=>assert.ok(await page.evaluate("(()=>{const r=document.querySelector('#actionsB').getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight})()"),'B is visible after scrolling'));
                // Opposite: A is selected again. A, not a permanent "last row", is the target.
                await page.goto('data:text/html,'+encodeURIComponent(fixture(theme)+'<!-- opposite -->'),{maxMs:7000});
                await page.evaluate("pickRow('B');pickRow('A')");await press();
                const a=await page.evaluate('result()');
                assert.deepEqual([a.focus,a.scroll],['openA','actionsA'],width+'/'+theme+': reselect A and Create');
                assert.match(a.notice,/already uploaded/);assert.equal(a.overflow,false);
                await h.eventually(async()=>assert.ok(await page.evaluate("(()=>{const r=document.querySelector('#actionsA').getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight})()"),'A is visible after scrolling'));
                console.log(width+'/'+theme+': both duplicate focus/scroll controls passed');
            } finally {await page.close();await context.dispose();}
        }
    } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
