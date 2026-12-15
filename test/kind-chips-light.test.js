'use strict';
// The kind chips' icons read on a light theme (12-15, the owner: "some icons are hard to see"; a scan in Gruvbox Light found
// a chip's icon at 1.47:1 against the cream): every kind takes a darker shade on a light page, 4.5:1 or more.
//   node test/kind-chips-light.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const css = fs.readFileSync(path.join(__dirname, '../public/css/community.css'), 'utf8');
const lum = (hex) => { const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const CREAM = '#fbf1c7';   // Gruvbox Light's page
const dark = [...css.matchAll(/^\.cm-kind\[data-kind="([a-z]+)"\] \{ --cm-tint: #[0-9a-f]{6}; \}/gm)].map((m) => m[1]);
assert.ok(dark.length >= 6, 'the kinds are read');
dark.forEach((kind) => {
    const m = new RegExp(`html\\[data-theme-mode="light"\\] \\.cm-kind\\[data-kind="${kind}"\\] \\{ --cm-tint: (#[0-9a-f]{6}); \\}`).exec(css);
    assert.ok(m, `${kind}: a light shade`);
    assert.ok(ratio(m[1], CREAM) >= 4.5, `${kind}: ${m[1]} reads on a light page (${ratio(m[1], CREAM).toFixed(2)}:1)`);
});
assert.ok(/html\[data-theme-mode="light"\] \.cm-kind \{ --cm-tint: var\(--accent-strong/.test(css), 'the default kind takes the strong accent');
console.log('kind chips: every icon reads on a light page');
