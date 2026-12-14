'use strict';
// The not-found page is the shared kit.gone (12-13, the owner, of "Paste not found" on a phone: "the button styles are lame,
// need icons, and the overall layout and design for these kinda pages needs overhaul"; before that 12-12, ui-note #619: its
// lede sat 176 px out of line). One card centred by the kit, the words under the title, the ways on (New paste, Browse
// pastes, Home) as the kit's buttons, a search of the pastes, the kit's stylesheet on the page. With openvibe-shared 4.434.0
// the buttons carry icons and the status chip, search, newest pastes and report link draw too.
const assert = require('assert');
const { errorPage } = require('../server/render/pages');
const kit = require('openvibe-shared/kit');

const html = errorPage({ status: 404, title: 'Page not found', message: 'Nothing lives at that address.',
    more: [{ href: '/p/abc', title: 'A newer paste', meta: '2h ago' }] });
assert.match(html, /<section class="ovk-gone[^"]*" aria-labelledby="ovk-gone-h">/, 'the shared lost page');
assert.match(html, /<h1 id="ovk-gone-h" class="ovk-gone-title">Page not found<\/h1>/, 'its title');
assert.match(html, /<p class="ovk-gone-text">Nothing lives at that address\.<\/p>/, 'the words under it');
for (const href of ['/new', '/pastes', '/']) assert.match(html, new RegExp(`class="ovk-btn[^"]*"[^>]*href="${href.replace(/\//g, '\\/')}"|href="${href.replace(/\//g, '\\/')}"[^>]*class="ovk-btn`), `a way on to ${href}`);
assert.match(html, /<link rel="stylesheet" href="[^"]*kit[^"]*\.css/, 'the kit\'s stylesheet is on the page');
assert.doesNotMatch(html, /<section class="error">/, 'not the old bare section');

// What 4.434.0's kit draws as well (skipped on an older pin).
if (/ovk-gone-find/.test(kit.gone({ title: 'x', search: { action: '/x' } }))) {
    assert.match(html, /<p class="ovk-gone-code"><b>404<\/b>/, 'the status chip');
    assert.match(html, /<form class="ovk-gone-find" role="search" action="\/pastes" method="get">/, 'a search of the pastes');
    assert.match(html, /<li><a href="\/p\/abc">/, 'the newest pastes to open instead');
    assert.match(html, /<p class="ovk-gone-foot"><a href="https:\/\/openvibe\.help\/tickets\/new\?site=openvibe\.community">/, 'a report link');
    const ways = html.slice(html.indexOf('ovk-gone-ways'), html.indexOf('</p>', html.indexOf('ovk-gone-ways')));
    assert.strictEqual((ways.match(/<svg class="ovk-i/g) || []).length, 3, 'every way on carries its icon');
}
assert.match(errorPage({ status: 410, title: 'This paste has burned' }), /ovk-gone/, 'a burned paste too');
console.log('error page: the shared lost page with its ways on, search and newest pastes');
