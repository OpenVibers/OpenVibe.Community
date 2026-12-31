'use strict';
// The home's lazy shared component must ask for the same content-versioned file as /pulse.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ovServe = require('openvibe-shared/serve');
const { homePage } = require('../server/render/pages');
const { pulsePage } = require('../server/render/pulse');

const js = fs.readFileSync(path.join(__dirname, '..', 'public/js/pulse-glimpse.js'), 'utf8');
const activity = [{ source: { service: 'community', type: 'post', id: 'fixture' },
    title: 'Sample public row', url: 'https://example.invalid/sample', occurred_at: '2026-12-30T00:00:00Z' }];
const page = homePage({ latest: [], languages: [], activity });
const tag = /<script src="\/js\/pulse-glimpse\.js\?v=[a-f0-9]+"[^>]*>/.exec(page);
assert.ok(tag, 'the actual home renders the lazy glimpse script');
const named = /data-ov-home-src="([^"]+)"/.exec(tag[0])?.[1] || null;
const pinned = ovServe.url('ov-home.js');

// Exercise only the real lazy loader in an inert document. No script is downloaded or evaluated;
// there is no feed, account, request, cookie, or service in this fixture.
function fixture({ near = false, observer = true, sectionPresent = true, existing = false, src = named } = {}) {
    const requests = [];
    let callback, disconnects = 0, observed = 0, appended = existing ? { addEventListener() {} } : null;
    const section = { querySelector: () => null };
    const document = {
        currentScript: { getAttribute: key => key === 'data-ov-home-src' ? src : null },
        getElementById: () => sectionPresent ? section : null,
        querySelector: () => appended,
        createElement: () => ({ setAttribute() {}, addEventListener() {} }),
        head: { appendChild(script) { appended = script; requests.push(script.src); } },
    };
    const sandbox = { document, window: {} };
    if (observer) sandbox.IntersectionObserver = class {
        constructor(fn) { callback = fn; }
        observe(el) { assert.equal(el, section); observed++; }
        disconnect() { disconnects++; }
    };
    vm.runInNewContext(js, sandbox);
    if (near && callback) callback([{ isIntersecting: true }]);
    return { requests, observed, get disconnects() { return disconnects; }, approach: () => callback?.([{ isIntersecting: true }]),
        distant: () => callback?.([{ isIntersecting: false }]) };
}

assert.deepEqual(fixture({ near: true }).requests, [pinned], 'approaching the home glimpse loads the pinned Shared asset');
assert.match(pinned, /^\/shared\/ov-home\.js\?v=[a-f0-9]+$/);
assert.equal(named, pinned, 'the home prints the installed Shared asset address');
assert.ok(pulsePage().includes('<script src="' + pinned + '" defer></script>'), '/pulse uses that identical address');
assert.match(page, /Sample public row/, 'the public fallback row is still printed');
const wait = fixture();
assert.equal(wait.observed, 1);
wait.distant();
assert.deepEqual(wait.requests, []);
wait.approach();
assert.equal(wait.disconnects, 1);
wait.approach();
assert.deepEqual(wait.requests, [pinned], 'repeated near reports do not append twice');
assert.deepEqual(fixture({ observer: false }).requests, [pinned], 'no observer: same pinned immediate loading');
assert.deepEqual(fixture({ near: true, existing: true }).requests, [], 'an existing script is reused');
assert.deepEqual(fixture({ near: true, sectionPresent: false }).requests, [], 'no pulse shelf: no request');
assert.deepEqual(fixture({ near: true, src: null }).requests, [], 'without a printed pin keep the server rows, not a bare script');
console.log('pulse-glimpse-pinned-asset: printed pin, lazy loader and no-request controls passed');
