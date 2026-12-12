'use strict';
// A picture paste's caption (12-12, the owner's phone: "Caught live on @alex's stream — https://openvibe.live/@alex" was
// plain text; "format link, custom styling"): its addresses are links, an OpenVibe one a pill with the site and the path,
// another site's opening in a new tab; nothing else in it becomes markup.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { captionHtml } = require('../server/render/pages');

const ov = captionHtml("🔴 Caught live on @alex's stream — https://openvibe.live/@alex");
assert.match(ov, /^🔴 Caught live on @alex&#39;s stream — <a class="cap-link is-ov" href="https:\/\/openvibe\.live\/@alex"><span class="cap-link-host">openvibe\.live<\/span><span class="cap-link-path">\/@alex<\/span><\/a>$/);
assert.doesNotMatch(ov, /target=/, 'an OpenVibe page opens in place');

const other = captionHtml('see https://www.example.com/a/b?c=1. and <b>x</b>');
assert.match(other, /<a class="cap-link" href="https:\/\/www\.example\.com\/a\/b\?c=1" target="_blank" rel="noopener nofollow ugc"><span class="cap-link-host">example\.com<\/span><span class="cap-link-path">\/a\/b\?c=1<\/span><i class="ovg-fill" data-ov-icon="external-link"/);
assert.match(other, /<\/a>\. and &lt;b&gt;x&lt;\/b&gt;$/, 'the full stop stays outside; markup stays text');

assert.strictEqual(captionHtml('javascript:alert(1) https://"onmouseover=1'), 'javascript:alert(1) https://&quot;onmouseover=1', 'no link from a quote or another scheme');
assert.match(captionHtml('https://openvibe.live/' + 'x'.repeat(60)), /<span class="cap-link-path">\/x{38}…<\/span>/, 'a long path is cut short in the pill (the link keeps it whole)');
assert.strictEqual(captionHtml(''), '');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'pages.js'), 'utf8');
assert.match(src, /<figcaption>\$\{captionHtml\(p\.content\)\}<\/figcaption>/, 'the picture paste uses it');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'community.css'), 'utf8');
assert.match(css, /\.shot figcaption \.cap-link \{[^}]*border-radius: 999px; text-decoration: none;/, 'a pill, never the running-text underline');
console.log('caption links: all checks passed');
