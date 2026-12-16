'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'pages.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'community.css'), 'utf8');
assert.match(pages, /hl\.lines === 1 \? 'line' : 'lines'/);
assert.match(css, /\.filters \.ov-sel \{ min-height: 44px !important; \}/);
console.log('Community: singular line count and 44 px Paste pickers');
