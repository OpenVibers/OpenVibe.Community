'use strict';
// An 18+ paste (12-13, Codex's note #652: an unlisted 18+ paste showed its text at once to a signed-out visitor): its
// body and its AI summary sit inside Shared's 18+ gate (data-ov-labels="18+", ov-labels.js + ov-gate.js), opened on its
// own page, and its author sees their own. An ordinary paste carries no gate; a locked one keeps its own card.
const assert = require('node:assert/strict');
const { pastePage } = require('../server/render/pages');

const base = { slug: 'icy-moon-90', title: 'A note', content: 'hello world', language: 'text', type: 'text', views: 3, created_at: '2026-12-12T10:00:00Z', visibility: 'unlisted', owner_subject: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', ai_summary: 'A short note.' };
const html = (p) => String(pastePage({ paste: p, related: [], user: null }));

const adult = html({ ...base, is_nsfw: 1 });
assert.match(adult, /<div class="paste-adult" data-ov-labels="18\+" data-ov-labels-opened data-ov-labels-owner="usr_01ARZ3NDEKTSV4RRFFQ69G5FAV">[\s\S]*id="paste-content"/, 'the body is inside the gate');
assert.match(adult, /<p class="summary" itemprop="description" data-ov-labels="18\+"/, 'and so is the AI summary');
const plain = html({ ...base, is_nsfw: 0 });
assert.doesNotMatch(plain, /data-ov-labels="18\+"/, 'an ordinary paste has no gate');
assert.match(plain, /id="paste-content"/);
const locked = html({ ...base, is_nsfw: 1, locked: 1 });
assert.doesNotMatch(locked, /paste-adult/, 'a locked paste keeps its own card');
// 12-13 (Codex's note #682): the gate said 18+ but the title still said NSFW. The page calls it 18+ everywhere.
assert.match(adult, /<h1 itemprop="headline"><span class="badge badge-nsfw">18\+<\/span> A note<\/h1>/, 'the title says 18+');
assert.doesNotMatch(adult, />NSFW</, 'never NSFW on the page');
const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'render', 'pages.js'), 'utf8');
assert.ok(src.includes("badge: p.is_nsfw ? '18+'") && src.includes("title: 'Mark as 18+'"), 'the card badge and the new-paste switch say 18+ too');
console.log('paste-adult-gate: an 18+ paste behind the shared gate, its author excepted; ordinary and locked pastes as before');
