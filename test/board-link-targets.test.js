'use strict';
// The forum's board links are 44 px targets on a touch screen (12-09, UI note #392: 21 px tall by hit test; UI note #433:
// Help and Clips still 34 and 36 px wide).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'community.css'), 'utf8');
assert.match(css, /@media \(pointer: coarse\) \{ \.board-title(, \.more)? \{ display: inline-flex; align-items: center; min-height: 44px; min-width: 44px; \} \}/);
console.log('board-link-targets: 44 px board links on a touch screen: passed');
