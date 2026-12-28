'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');
const { OWN_LINKS, publicPage } = require('./helpers/finished-first-paint');
for (const [url, active] of [['/', null], ['/pastes', '/pastes'], ['/forum','/forum'], ['/pulse','/pulse']]) {
    test(url + ' public first paint uses the installed Shared release', () => {
        const { document: d } = parseHTML(publicPage(url));
        const mount = d.querySelector('#navbar-mount'), nav = mount.querySelector('nav[data-ov-hydrate]');
        assert.equal(d.querySelectorAll('#navbar-mount').length, 1);
        assert.ok(nav?.getAttribute('data-ov-hydrate'), 'first paint contains the hydratable navbar');
        assert.equal(mount.querySelectorAll('nav[data-ov-hydrate]').length, 1);
        assert.ok(nav.querySelector('.ov-mark svg'), 'brand drawn');
        assert.equal(nav.querySelector('.name').textContent, 'OpenVibe.Community');
        assert.ok(nav.querySelector('#openvibe-burger svg'), 'menu drawn');
        assert.ok(nav.querySelector('.openvibe-navbar-links svg'), 'link icons drawn');
        assert.ok(nav.querySelector('#openvibe-login-btn svg'), 'reserved account slot drawn');
        assert.deepEqual([...new Set([...nav.querySelectorAll('a.active')].map(a => a.getAttribute('href')))], active ? [active] : []);
        assert.ok(d.querySelector('#fixture-main [data-ov-icon="clipboard"] svg'), 'ordinary page icon drawn');
        const fallback = [...mount.querySelectorAll('noscript nav a')].map(a => a.getAttribute('href'));
        const links = [...nav.querySelectorAll('a')].map(a => a.getAttribute('href'));
        for (const href of OWN_LINKS) {
            assert.equal(fallback.filter(x => x === href).length, 1, 'no-JS link ' + href);
            if (href !== '/') assert.ok(links.includes(href), 'normal nav preserves ' + href);
        }
        assert.equal(d.querySelectorAll('style[data-ov-first-nav]').length, 1);
    });
}
test('prior-good public body, canonical, no-item marker and own destinations survive either shell', () => {
    const { document: d } = parseHTML(publicPage('/pastes'));
    assert.equal(d.querySelector('#fixture-main').textContent.trim(), 'Public fixture');
    assert.equal(d.querySelector('#main').getAttribute('data-ov-view-open'), null);
    assert.equal(d.querySelector('link[rel=canonical]').getAttribute('href'), 'https://openvibe.community/pastes');
    const links = [...d.querySelectorAll('#navbar-mount a')].map(a => a.getAttribute('href'));
    for (const href of OWN_LINKS) assert.ok(links.includes(href), 'retained ordinary link ' + href);
});
