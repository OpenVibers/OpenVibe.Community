'use strict';
// Both real-page geometry fixtures load the theme script. Assert the block at
// their browser-page creation, without ever opening a page or using a network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

for (const file of ['board-topic-icons-centred-chrome.test.js', 'more-link-glyph-cells-stay-centred-chrome.test.js']) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const pages = [...source.matchAll(/\bh\.openPage\([^;]*?\{([^}]*?)\}\s*\)/g)];
    assert.ok(pages.length, file + ': creates a shared-harness page');
    for (const [, options] of pages) {
        assert.match(options, /\bblock\s*:\s*\[[^\]]*['"]https:\/\/openvibe\.network\/\*['"][^\]]*\]/,
            file + ': every page blocks the production theme origin before navigating');
    }
}
console.log('browser theme fixtures block the production theme origin');
