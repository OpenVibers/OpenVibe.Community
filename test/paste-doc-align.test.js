'use strict';
// A Markdown paste's text starts where its title and author do (12-10, #452: a document shared with specific people
// had its title and author in line at 1280 and 390, but its first line sat 27px to the right at 1280 and 16px at 390,
// the card's border and side padding). The document is page text under the title: no side padding, border or margin
// at any width, and it sits in the same column as the header.
//   node test/paste-doc-align.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pastePage } = require('../server/render/pages');

const css = fs.readFileSync(path.join(__dirname, '../public/css/community.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every declaration block whose selector list names exactly this selector, media queries included. */
function rulesFor(selector) {
    const out = [];
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const sels = m[1].split(',').map((s) => s.trim());
        if (sels.includes(selector)) out.push(m[2]);
    }
    return out;
}

/** True when a block moves its content off the column's left or right edge. */
function insets(block) {
    return block.split(';').map((d) => d.trim()).filter(Boolean).some((d) => {
        const [prop, ...rest] = d.split(':');
        const name = prop.trim();
        const value = rest.join(':').trim();
        if (/^(padding|margin)-(left|right|inline|inline-start|inline-end)$/.test(name)) return !/^0(px)?$/.test(value);
        if (/^(border|border-left|border-right|border-inline|border-inline-start|border-width)$/.test(name)) return !/^(0|none)\b/.test(value);
        if (name === 'padding' || name === 'margin') {
            const parts = value.split(/\s+/);
            const right = parts[1] || parts[0];
            const left = parts[3] || parts[1] || parts[0];
            return ![left, right].every((x) => /^0(px)?$/.test(x));
        }
        return false;
    });
}

const doc = rulesFor('.paste-doc');
assert.ok(doc.length >= 2, 'the document has its rules, the phone one too');
doc.forEach((block) => assert.ok(!insets(block), `the document is not inset: .paste-doc {${block}}`));
['.paste-head', '.paste-head h1', '.paste-meta'].forEach((sel) => rulesFor(sel)
    .forEach((block) => assert.ok(!insets(block), `${sel} is not inset either: {${block}}`)));

// The page: a Markdown paste shared with specific people. The document follows the header in the same article, with
// nothing between them that could move it.
const paste = {
    slug: 'quiet-river-12', title: 'Release notes', content: '# Release notes\n\nThe first line.\n\n## Next\n\nMore.',
    language: 'markdown', type: 'text', views: 2, created_at: '2026-12-10T06:00:00Z', visibility: 'unlisted',
    owner_subject: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', username: 'owner',
};
const html = String(pastePage({ paste, related: [], user: null, share: { audience: 'people' } }));
assert.match(html, /specific people/, 'the page says who it is shared with');
assert.match(html, /<\/header>\s*<div class="md paste-doc"><p>The first line\.<\/p>/, 'the document comes straight after the title and author');
console.log('paste-doc-align: a document starts in line with its title and author, on a phone and a wide screen');
