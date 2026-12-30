'use strict';
// A paste card's preview (server/render/pages.js pasteCard) shows up to 300 characters of its paste, and says "…" only
// where something was cut: a paste of exactly 300 characters is shown whole.
const assert = require('assert');
const pages = require('../server/render/pages');

const card = (content) => pages.pasteCard({ slug: 'preview-1', title: 'Preview', type: 'paste', language: 'text', visibility: 'public', content, created_at: '2026-12-28 10:00:00' });
const preview = (html) => (html.match(/<pre class="card-code"[^>]*>([\s\S]*?)<\/pre>/) || [])[1];

assert.strictEqual(preview(card('a'.repeat(299))), 'a'.repeat(299), '299 characters: whole, no "…"');
assert.strictEqual(preview(card('a'.repeat(300))), 'a'.repeat(300), '300 characters: whole, no "…"');
assert.strictEqual(preview(card('a'.repeat(301))), `${'a'.repeat(300)}…`, '301 characters: the first 300 and "…"');
console.log('pastes card preview: "…" only where the preview cut the paste');
