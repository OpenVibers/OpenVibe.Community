'use strict';
// UI-note rechecks (12-16): the open notes' simple fixes — the Pastes pickers and the General forum's toolbar/RSS
// touch targets (#749, #1625) and the shared feed avatar's initial contrast in Abyss (#750).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'community.css'), 'utf8');
const coarse = /@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g;
const blocks = [...css.matchAll(coarse)].map((m) => m[1]).join('\n');
assert.match(blocks, /\.filters \.ov-sel \{ position: relative; \}/);
assert.match(blocks, /\.filters \.ov-sel::after \{[^}]*top: -4px; bottom: -4px;[^}]*\}/);
assert.ok(!blocks.includes('.filters select'), 'the dead native-select rule is gone');
assert.match(blocks, /\.rss-link \{ position: relative; \}/);
assert.match(blocks, /\.rss-link::after \{[^}]*top: -14px; bottom: -14px;[^}]*\}/);
assert.match(blocks, /\.board-toolbar \.btn, \.board-toolbar \.tool-btn \{ position: relative; \}/);
assert.match(blocks, /\.board-toolbar \.btn::after, \.board-toolbar \.tool-btn::after \{[^}]*top: -4px; bottom: -4px;[^}]*\}/);
assert.match(css, /body \.ovh-face, body \.ovh-av \{ background: var\(--accent-strong, var\(--accent, #3472d8\)\); color: var\(--on-accent-strong, var\(--on-accent, #fff\)\); \}/);
console.log('ui-notes-fixes: Pastes picker buttons, General forum touch targets and Pulse avatar contrast: ok');
