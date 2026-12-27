'use strict';
const express = require('express');
const path = require('path');
const { forumSpacePage } = require('../../server/render/board');

async function start({ serve = require('openvibe-shared/serve') } = {}) {
    const app = express();
    app.use('/shared', serve.handler());
    app.use(express.static(path.join(__dirname, '../../public')));
    const threads = ['Pinned', 'Locked', 'Busy', 'Ordinary'].map((title, index) => ({
        id: index + 1, slug: title.toLowerCase(),
        title: index % 2 ? title + ' topic with a longer title that wraps onto several lines in the forum table, with enough detail to keep the full discussion readable without shortening the heading' : title + ' topic',
        pinned: index === 0, locked: index === 1, reply_count: index === 2 ? 20 : 0,
        views: 12, created_at: '2026-12-01T12:00:00Z', last_activity_at: '2026-12-02T12:00:00Z',
        author: { username: 'example', display_name: 'Example' },
    }));
    app.get('/', (req, res) => {
        const html = forumSpacePage({
            space: { slug: 'general', name: 'General', visibility: 'public', votes: false, statuses: [] },
            threads, page: 1, pages: 1, total: threads.length, user: null, viewer: {},
        });
        // This fixture exercises the server's real table and styles without account/network activity.
        // Keep the actual theme loader and glyph hydration used by the page.
        res.type('html').send(String(html).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,
            tag => /src="[^"]*theme-loader/.test(tag) ? tag : '')
            .replace('</body>', `<script src="${serve.url('ov-glyphs.js')}"></script></body>`));
    });
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => new Promise(resolve => server.close(resolve)) };
}

module.exports = { start };
