'use strict';
// The not-found page lines up (12-12, ui-note #619: "Page not found and the line under it are 176px out of line").
// .lede caps its width at 46rem and had no auto margins, so on a wide screen its box sat at the left while the heading
// above it was centred. On the error page the lede's box is centred too, and the page still draws its lede.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'community.css'), 'utf8');
assert.match(css, /\.error \{ text-align: center;/);
assert.match(css, /\.error \.lede \{ margin-left: auto; margin-right: auto; \}/, 'the lede box is centred under the heading');
const { errorPage } = require('../server/render/pages');
const html = errorPage({ status: 404, title: 'Page not found', message: 'Nothing lives at that address.' });
assert.match(html, /<section class="error">[\s\S]*<p class="lede">Nothing lives at that address\.<\/p>/);
console.log('error page centred: the lede box sits under the heading');
