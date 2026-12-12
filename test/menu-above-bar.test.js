'use strict';
// A phone's menu sheet (Delete thread's "This deletes your thread…" among them) clears Shared's app bar (12-12, Codex's
// newcomer walk: the bottom navigation covered the delete confirmation).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/community.css'), 'utf8');
const phone = css.match(/@media \(max-width: 640px\) \{ \.tool-word[^\n]*/);
assert.ok(phone, 'the phone rule');
assert.match(phone[0], /\.menu-pop \{ position: fixed;[^}]*bottom: calc\(12px \+ max\(var\(--ovb-dock, var\(--ovnav-appbar-h, 0px\)\), env\(safe-area-inset-bottom, 0px\)\)\)/);
console.log('menu-above-bar: the phone menu sheet sits above the app bar');
