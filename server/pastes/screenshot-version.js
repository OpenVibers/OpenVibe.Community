'use strict';

const crypto = require('node:crypto');

// Internal page metadata only: symbol keys survive the page's object copies but never enter JSON.
// Scope the opaque version to this paste, so the stored Media object id is not sent to browsers.
const VERSION = Symbol('screenshot version');

function screenshotVersionFor(row) {
    if (row.type !== 'screenshot' || !row.screenshot_url || !row.slug || typeof row.media_ref !== 'string' || !row.media_ref) return {};
    return { [VERSION]: crypto.createHash('sha256').update(JSON.stringify([row.slug, row.media_ref])).digest('hex').slice(0, 24) };
}

function versionedScreenshot(address, paste) {
    const version = paste[VERSION];
    if (!version) return address;
    return `${address}${address.includes('?') ? '&' : '?'}v=${version}`;
}

module.exports = { screenshotVersionFor, versionedScreenshot };
