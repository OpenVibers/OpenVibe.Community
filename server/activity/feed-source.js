'use strict';
/**
 * GET /api/v1/feed/public — Community's newest public things for the one feed (openvibe-shared/feed-source),
 * mapped from the same public activity list GET /api/v1/activity serves (server/activity/service.js):
 * pastes, threads, posts and accepted submissions, public rows only (the SQL there decides visibility),
 * newest first. The activity item's own fields carry over (id, type, title, text, url, at, picture,
 * actor subject, counts); its kind maps to the feed's kinds ('pic' stays pic, everything else is a post).
 * The activity `origin` (user/ai/system) has no feed-source field and is not carried.
 */
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');

function feedItem(i) {
    return {
        id: String(i.id),
        type: String(i.type || ''),
        kind: i.kind === 'pic' ? 'pic' : 'post',
        title: i.title,
        ...(i.text ? { text: i.text } : {}),
        url: i.url,
        at: i.at,
        ...(i.picture_url ? { picture: i.picture_url } : {}),
        ...(i.actor ? { actor: { subject: String(i.actor) } } : {}),
        ...(i.counts && Object.keys(i.counts).length ? { counts: i.counts } : {}),
    };
}

function createCommunityFeed({ activity, config = {}, log = console } = {}) {
    const origin = String(config.baseUrl || 'https://openvibe.community').replace(/\/+$/, '');
    return createFeedSource({
        site: 'community',
        siteName: 'Community',
        origin,
        log,
        list: async ({ limit }) => (await activity.list({ limit })).map(feedItem),
    });
}

module.exports = { createCommunityFeed, FEED_PATH, feedItem };
