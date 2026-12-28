'use strict';
// Actual Community layout with only public URL configuration; do not load local credentials or boot Community.
const path = require('node:path');
const cfg = require.resolve('../../server/config');
require.cache[cfg] = { id: cfg, filename: cfg, loaded: true, exports: {
    baseUrl: 'https://openvibe.community', liveUrl: 'https://openvibe.live', isProduction: false,
} };
const { renderPage } = require('../../server/render/layout');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
const OWN_LINKS = ['/', '/forum', '/pastes', '/pulse', '/new'];
const ACTIVE = { '/': 'home', '/forum': 'spaces', '/pastes': 'pastes', '/pulse': 'pulse' };
function publicPage(url) {
    return renderPage({ canonicalPath: url, active: ACTIVE[url], title: 'Public fixture',
        body: '<p id="fixture-main"><i data-ov-icon="clipboard"></i> Public fixture</p>' });
}
module.exports = { SHARED, OWN_LINKS, publicPage };
