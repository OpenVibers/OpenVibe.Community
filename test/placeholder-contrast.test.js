'use strict';
// Placeholders in the theme's muted text, not the browser's grey (12-09, UI note #441, Codex's light-theme walk: #757575
// read 4.10:1 on a thread's paste-a-link field under Cloud).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'community.css'), 'utf8');
assert.match(css, /\ninput::placeholder, textarea::placeholder \{ color: var\(--text-muted, #8b98ad\); opacity: 1; \}/);
console.log('placeholder-contrast: placeholders use the muted text colour: passed');
