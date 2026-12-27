'use strict';
const express = require('express');
const path = require('path');
const { homePage, pastePage } = require('../../server/render/pages');

async function start({ serve = require('openvibe-shared/serve') } = {}) {
    const app = express();
    app.use('/shared', serve.handler());
    app.use(express.static(path.join(__dirname, '../../public')));
    const paste = { slug: 'quiet-river-12', title: 'Release notes', content: '# Release notes\n\nThe first line.',
        language: 'markdown', type: 'text', views: 2, created_at: '2026-12-10T06:00:00Z', visibility: 'unlisted',
        owner_subject: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV', username: 'owner' };
    app.get(['/', '/paste'], (req, res) => {
        const html = req.path === '/' ? homePage({ latest: [], languages: [], user: null, roadmap: [{ slug: 'steady-controls', title: 'Steady controls', status: 'planned', last_activity_at: paste.created_at }], activity: [{ source: { service: 'community' }, origin: 'person', title: 'Release notes', url: '/p/quiet-river-12', occurred_at: paste.created_at }] })
            : pastePage({ paste, related: [{ ...paste, slug: 'other-notes-34', title: 'Other notes' }], user: null });
        // Render real pages while keeping account and network scripts out of this fixture.
        res.type('html').send(String(html).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,
            tag => /src="[^"]*theme-loader/.test(tag) ? tag : '')
            .replace('</body>', `<script src="${serve.url('ov-glyphs.js')}"></script></body>`));
    });
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => new Promise(resolve => server.close(resolve)) };
}
module.exports = { start };
