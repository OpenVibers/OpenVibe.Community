'use strict';
// Home's Across OpenVibe: the real rendered shelf and its actual sibling callback must use the navbar's shared URL.
// No feed requests, accounts, activity records or live services; the cards stay as printed until the stub feed draws.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ovServe = require('openvibe-shared/serve');
const { homePage } = require('../server/render/pages');
const { FEED_SIBLINGS } = require('../server/render/pulse');
const src = fs.readFileSync(path.join(__dirname, '../public/js/pulse-glimpse.js'), 'utf8');
const navbar = fs.readFileSync(require('openvibe-shared/files').path('navbar.js'), 'utf8');
const rev = /'items\.js': '([a-f0-9]+)'/.exec(navbar);
assert.ok(rev);
const activity = [{ source: { service: 'community' }, title: 'Fixture activity', url: '/fixture', text: 'A sample', origin: 'system', occurred_at: '2026-12-31T00:00:00Z' }];
const page = homePage({ latest: [], languages: [], user: null, activity });
const tag = /<section[^>]*id="pulse"[^>]*>/.exec(page)[0];
const unescape = s => s.replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
const attr = /data-ov-sibling="([^"]*)"/.exec(tag);
function run(value) {
    let opts;
    const rows = { style: {} };
    const section = { getAttribute: n => n === 'data-ov-sibling' ? value : null, querySelector: () => rows, insertBefore() {} };
    const box = { hidden: null, querySelector: () => ({}), remove() {} };
    const sandbox = { document: { getElementById: () => section, createElement: () => box, cookie: '' },
        window: { OpenVibeHome: { glimpse: true, feed: (_, o) => { opts=o; } }, matchMedia: () => ({matches:false}) } };
    vm.runInNewContext(src,sandbox);
    assert.ok(opts,'the actual glimpse entry point mounted');
    assert.equal(rows.style.display,'none','the existing printed rows give way only when cards are drawn');
    return opts;
}
const opts=run(attr ? unescape(attr[1]) : null);
assert.equal(opts.sibling('items.js'), '/shared/items.js?v='+rev[1], 'actual home callback resolves the same items URL as navbar, never bare');
assert.ok(attr,'home shelf names the versioned sibling addresses');
const named=JSON.parse(unescape(attr[1]));
for (const name of FEED_SIBLINGS) {
    assert.equal(named[name],ovServe.url(name),name+' exact installed pin');
    assert.equal(opts.sibling(name),named[name],name+' same callback URL');
}
assert.equal(opts.sibling('ov-other.js'),'/shared/ov-other.js');
for(const value of [null,'not JSON','null','{"items.js":42}']) assert.equal(run(value).sibling('items.js'),'/shared/items.js','old/malformed/nonstring shelf keeps prior fallback');
assert.ok(page.includes('Fixture activity'),'original server row remains');
assert.ok(!homePage({latest:[],languages:[],user:null,activity:[]}).includes('id="pulse"'),'no empty shelf added');
console.log('pulse-glimpse-loads-once: exact navbar/feed URLs and fallback/empty controls passed');
