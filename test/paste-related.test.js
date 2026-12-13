'use strict';
// A public paste ends with Elsewhere on OpenVibe (plan 10r(c), 12-12; Shared ov-related.js, 4.419.0, loaded by the navbar for
// [data-ov-related]). A locked, unlisted or private paste shows none: its title never goes to a search.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'pages.js'), 'utf8');
assert.match(src, /\$\{!locked && p\.visibility === 'public' && p\.title \? `<section class="section cm-related" data-ov-related data-q="\$\{esc\(p\.title\)\}" data-site="openvibe\.community" data-limit="6"><\/section>` : ''\}/, 'public pastes only, the title escaped');
console.log('paste-related: a public paste asks for the same elsewhere on OpenVibe; nothing private is searched');
