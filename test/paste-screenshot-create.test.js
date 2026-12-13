'use strict';
// New paste, Screenshot (UI note #649, Codex signed in at 1280 px, 12-12): with a valid PNG chosen, Create paste left the
// filled form in place with nothing said where they looked. Two holds did it: the "did you upload this before?" check
// still running stopped Create with a line in the file row, and a duplicate stopped it with a line there too. A check
// still running no longer holds Create (the server checks uploads itself); a duplicate says so by the button as well,
// and its row comes into view with focus on its first choice.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'community.js'), 'utf8');
const at = src.indexOf('var common = { title: el.title.value');
const submit = src.slice(at, at + 4000);
assert.ok(at > 0, 'the submit handler is there');
assert.ok(!/if \(shotChecking\) \{[^}]*return;/.test(submit), 'a check still running never holds Create back');
const dup = /if \(shotDuplicate && !shotKeepBoth\) \{([\s\S]*?)return;\s*\}/.exec(submit);
assert.ok(dup, 'a duplicate is answered');
assert.ok(/status\.textContent = dupMsg/.test(dup[1]) && /sayShot\(dupMsg, true\)/.test(dup[1]), 'by the button and in its row');
assert.ok(/scrollIntoView/.test(dup[1]) && /\.focus\(/.test(dup[1]), 'its row comes into view, its first choice focused');
assert.ok(/status\.textContent = 'Uploading your image…'/.test(submit), 'the upload is said by the button too');
console.log('paste-screenshot-create: Create never waits on the check; a duplicate is said by the button and its row shows');
