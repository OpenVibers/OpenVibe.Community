'use strict';
// The home's "Across OpenVibe" is a glimpse of the same feed as /pulse and the menu's Feed (12-12, the owner, UI note 572:
// "pulse/feed should be same"): the shared OpenVibeHome.feed in glimpse mode on Community's feed proxy, asked for only near
// the screen; the server's rows stay for a reader without script and come back if the feed does not answer.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pulse-glimpse.js'), 'utf8');
assert.match(js, /H\.feed\(box, \{\n\s+frameBase: '\/api\/v1',/, 'the same feed proxy as /pulse');
assert.match(js, /H\.glimpse !== true/, 'only a Shared that draws a glimpse');
assert.match(js, /moreLabel: 'All of Pulse',\n\s+moreHref: '\/pulse',/);
assert.match(js, /rootMargin: '800px 0px'/, 'loaded near the screen');
assert.match(js, /rows\.style\.display = 'none';/, 'the rows give way to the cards (their display: grid beats [hidden])');
assert.match(js, /feedMissing: function \(\) \{ box\.remove\(\); if \(rows\) rows\.style\.display = ''; \}/, 'and come back without a feed');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'pages.js'), 'utf8');
assert.match(pages, /\$\{kit\.list\(items\.slice\(0, 5\)\.map\(pulseRow\)\)\}<script src="\$\{asset\('js\/pulse-glimpse\.js'\)\}" data-ov-home-src="\$\{esc\(ovServe\.url\('ov-home\.js'\)\)\}" defer><\/script><\/section>/);
console.log('pulse glimpse: the home shows the same feed as /pulse and the menu');
