'use strict';
// A paste whose lines are drawn opens unwrapped (12-16, Codex's UI note #1385: an ASCII-art paste opened wrapped at
// 390 px and its rows split). Prose still opens wrapped.
const assert = require('assert');
const { looksDrawn } = require('../server/render/pages');
const art = `+----------------------------------------+
|   OOOOO  PPPPP  EEEEE N   N V   V IIIII |
|   O   O  P   P  E     NN  N V   V   I   |
|   OOOOO  PPPPP  EEEE  N N N V   V   I   |
+----------------------------------------+
|  [01] MATICUS LIVESTREAM               |`;
assert.strictEqual(looksDrawn(art), true, 'a box of text');
assert.strictEqual(looksDrawn('┌──────┐\n│ hi   │\n│ there│\n└──────┘'), true, 'box drawing');
assert.strictEqual(looksDrawn('Name      Score   Time\nalex      120     4:02\nquinn     98      3:51\nbanana    77      5:10'), true, 'columns held by spaces');
const prose = 'I tried the new chat today and it was great.\nThe composer keeps my draft when I switch tabs.\nOne thing: the emoji picker opens slowly on my phone.\nOtherwise it is a big step up from last week.';
assert.strictEqual(looksDrawn(prose), false, 'prose');
assert.strictEqual(looksDrawn('just one line'), false, 'too short to say');
console.log('paste-drawn-unwrapped: drawn text opens unwrapped; prose still wraps');
