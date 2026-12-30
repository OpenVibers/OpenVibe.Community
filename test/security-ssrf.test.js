'use strict';
/**
 * SSRF (roadmap WS-R task 5). Community fetches no URL a user chooses: no link previews, unfurls,
 * avatar or image imports, user webhooks or screenshots of URLs. Every outbound call goes to a base URL
 * from the owner's environment (Network, Media, Events, VIP, Chat, Search, a Discord webhook
 * variable the owner allowlisted, Discord's gateway), so there is no egress guard to test. Two
 * things keep it that way:
 *
 *   1. A ratchet over server/: every outbound call site (fetch, http(s).request/get, WebSocket, net/tls,
 *      dns, child_process, and the SDK clients that make requests) is counted per file and must match
 *      the classified inventory below. A new one fails this test until someone writes down where it goes
 *      and why the URL is not the user's (and, if it is, routes it through openvibe-shared/egress).
 *   2. Everywhere a person or a service can hand Community a URL (a Pulse item's url, links and image
 *      syntax in posts and comments, paste content, a screenshot's page_url, a chat room reference, a relay
 *      mapping), a canary server on loopback must never be called.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

// file → [call sites, where they go and why the URL is not a user's]
const INVENTORY = {
    'server/app.js': [1, 'createAuthClient(config): the Network JWKS (OV_NETWORK_INTERNAL_URL)'],
    'server/auth/routes.js': [1, 'createAuthClient(config): Network\'s keys (openvibe-sdk/auth, OV_NETWORK_INTERNAL_URL); the OAuth token/revoke calls are openvibe-sdk/sso\'s now'],
    'server/chat-rooms.js': [1, 'OV_CHAT_INTERNAL_URL /api/chat/rooms/<slug>/attachments; the slug must match ROOM_SLUG and is encoded'],
    'server/events.js': [3, 'service token (Network) and the outbox publisher: EVENTS_URL'],
    'server/forum/routes.js': [1, 'The forum index\'s Who\'s online (12-11): Network\'s /api/frame/online?site=community at the configured Network address (OV_NETWORK_INTERNAL_URL, the operator\'s), a fixed path and query, no redirect, 2 s, held 30 s'],
    'server/forum/roadmap-activity.js': [1, 'The roadmap\'s latest steps (12-12): Network\'s /api/v1/changelog?service=<id> at the configured Network address (OV_NETWORK_INTERNAL_URL); the id must match a site id from docs/roadmap/public.json and is encoded'],
    'server/forum/api.js': [1, 'Media composer attachment keep at the configured mediaUrl origin and a fixed path; the attachment id is validated as att_ plus a ULID'],
    'server/identity/ai-training.js': [1, 'Network /oauth/token (its service token) and, through openvibe-sdk/ai-training, /internal/ai-training/check (OV_NETWORK_INTERNAL_URL, fixed paths); the body is usr_ ids only, never a user URL'],
    'server/identity/network.js': [6, 'Network /internal/identity/resolve-batch, /internal/identity/resolve?username= and /internal/identity/test-subjects with a service token, and (agents posting for their person, 12-17) a second token client (network.project.read) for /internal/agents/<id>, the id taken from the verified agent token\'s sub and encoded (configured base, fixed paths, never a user URL)'],
    'server/render/pages.js': [1, 'not a call: the home page shows a fetch() sample as text (never executed)'],
    'server/identity/account-data.js': [2, 'Network /oauth/token and /internal/account-exports and /internal/account-deletions (fixed paths) with a service token'],
    'server/identity/profile-module.js': [3, 'Network modules API (community.profile) with a service token'],
    'server/comments/service.js': [1, 'OpenVibe.Pics GET /api/v1/pictures/<id> at the fixed https://openvibe.pics origin, no redirect, to ask whether a picture is active; the id must match the picture-ID shape and is encoded'],
    'server/comments/forum-links.js': [2, 'Public item lookup at fixed OpenVibe.Live or OpenVibe.Pics origins, and (Around OpenVibe, 12-11) at Network\'s own internal address (OV_NETWORK_INTERNAL_URL, the operator\'s): the validated service, type and id go as query values on a fixed API path, redirects are rejected, 3 s'],
    'server/media/files.js': [2, 'OV_MEDIA_INTERNAL_URL v1 file store, service token'],
    'server/media/objects.js': [3, 'OV_MEDIA_INTERNAL_URL Object API v2 and normalize-image paths, service token; fixed Media base, never a user URL'],
    'server/views/media-views.js': [2, 'OpenVibe.Media view counts: GET /api/v1/views/counts (public refs batch and real=1 with Community\'s service token, audience openvibe.media) at OV_MEDIA_INTERNAL_URL, fixed path; refs are validated and encoded, never a user URL'],
    'server/pastes/review.js': [2, 'OpenVibe.Vision /api/v1/review (OV_VISION_URL, fixed path) with a service token; only the paste\'s Media URL is sent'],
    'server/observability.js': [1, '/api/ready probes of the configured Media health URL'],
    'server/pulse/consumer.js': [2, 'Events subscriptions API (EVENTS_URL) with a service token; the remaining consumer handles revocations, blocks, VIP and account data only'],
    'server/feed/proxy.js': [1, 'Network /api/v1/feed, /search, /examples and /wall at the configured networkInternalUrl (OV_NETWORK_INTERNAL_URL), fixed paths; the person\'s own session token goes along, never a user URL'],
    'server/feed/frame.js': [1, 'Network /api/frame/comments/resolve, /wall, /status, /attachments and /actor at the configured networkInternalUrl (OV_NETWORK_INTERNAL_URL), fixed paths; only the person\'s own Bearer token goes along, never a user URL'],
    'server/relay/discord-gateway.js': [1, 'DISCORD_GATEWAY_URL (owner) or the resume_gateway_url Discord\'s READY names'],
    'server/relay/discord.js': [1, 'a Discord webhook URL read from an environment variable the owner allowlisted; mappings name the variable, never a URL'],
    'server/relay/events-worker.js': [3, 'Events pull API (EVENTS_URL) with a service token'],
    'server/search/query.js': [1, 'OV_SEARCH_INTERNAL_URL /api/v1/search, the query in URLSearchParams'],
    'server/forum/follows.js': [2, 'Network /oauth/token (its service token) and /internal/notifications/push-bulk (OV_NETWORK_INTERNAL_URL, fixed paths): a forum\'s followers hear of a new topic; the body names subjects and a Community link, never a URL anyone handed in'],
    'server/sharing.js': [2, 'Network identity resolve/resolve-batch and /internal/notifications/push (OV_NETWORK_INTERNAL_URL, fixed paths) with a service token; a name is an exact @name, never a URL'],
    'server/vip/index.js': [2, 'OV_VIP_INTERNAL_URL policy evaluate, service token'],
};
const PATTERNS = [
    /\b(?:fetch|fetchImpl)\s*\(/g, /\bhttps?\.(?:request|get)\s*\(/g, /\bnew\s+WebSocket\w*\s*\(/g, /\b(?:net|tls)\.(?:connect|createConnection)\s*\(/g,
    /\bdns\.\w+\s*\(/g, /\bchild_process\b/g, /\bundici\b/g, /\baxios\b/g, /\bpuppeteer\b|\bplaywright\b/g,
    /\b(?:createClient|createServiceTokenClient|createTokenClient|createEventsClient|createVipClient|createModulesClient|createAuthClient)\s*\(/g,
];

function inventory() {
    const root = path.join(__dirname, '..');
    const out = {};
    (function walk(dir) {
        for (const f of fs.readdirSync(dir)) {
            const p = path.join(dir, f);
            if (fs.statSync(p).isDirectory()) { walk(p); continue; }
            if (!p.endsWith('.js')) continue;
            const code = fs.readFileSync(p, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
            let n = 0;
            for (const line of code) for (const re of PATTERNS) n += (line.match(re) || []).length;
            if (n) out[path.relative(root, p).split(path.sep).join('/')] = n;
        }
    })(path.join(root, 'server'));
    return out;
}

(async () => {
    await check('every outbound call site in server/ is in the classified inventory (a new one must be classified here)', async () => {
        const found = inventory();
        const problems = [];
        for (const [file, n] of Object.entries(found)) {
            if (!INVENTORY[file]) problems.push(`${file}: ${n} new outbound call site(s): classify them (where they go; is the URL a user's?)`);
            else if (INVENTORY[file][0] !== n) problems.push(`${file}: ${n} outbound call sites, inventory says ${INVENTORY[file][0]}: classify the change`);
        }
        for (const file of Object.keys(INVENTORY)) if (!found[file]) problems.push(`${file}: no outbound call left, drop it from the inventory`);
        assert.deepStrictEqual(problems, []);
    });

    // ── community mode: URLs people and services hand in are never fetched ──
    const hits = [];
    const canary = await new Promise((resolve) => {
        const s = http.createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.end('canary'); });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const C = `http://127.0.0.1:${canary.address().port}`;
    const t = await boot({
        authority: 'community',
        env: { OV_CHAT_INTERNAL_URL: 'http://127.0.0.1:9', OV_VIP_INTERNAL_URL: 'http://127.0.0.1:9', OV_SEARCH_INTERNAL_URL: 'http://127.0.0.1:9' },
        pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 },
        appOpts: {
            startRelay: false,
            forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 },
            commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } },
        },
    });
    const net = t.network;
    const u = net.addUser({ network_user_id: 51, username: 'ursula' });
    const boss = net.addUser({ network_user_id: 52, username: 'boss' });
    const jwt = net.sign({ id: 51, subject_id: u.subject_id, username: 'ursula', role: 'user' });
    const bossJwt = net.sign({ id: 52, subject_id: boss.subject_id, username: 'boss', role: 'admin' });
    const send = async (method, p, { cookie = jwt, token, json, body, headers = {} } = {}) => {
        const h = { ...headers };
        if (cookie && !token) h.cookie = `ov_token=${cookie}`;
        if (token) h.authorization = `Bearer ${token}`;
        if (json !== undefined) h['content-type'] = 'application/json';
        const res = await fetch(t.base + p, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body, redirect: 'manual' });
        return { status: res.status, text: await res.text() };
    };

    await check('URLs people and services hand in (post links and images, comments, pastes, page_url, chat rooms, relay mappings) are never fetched', async () => {
        const urls = [`${C}/pulse`, `${C}/post`, `${C}/img.png`, 'http://169.254.169.254/latest/meta-data/', `${C}/comment`, `${C}/paste`, `${C}/page`, `${C}/r/room-one`];
        const th = await send('POST', '/api/v1/spaces/general/threads', { json: { title: 'links', body: `see [this](${urls[1]}) and ![img](${urls[2]}) and <img src="${urls[3]}"> ${urls[1]}` } });
        assert.strictEqual(th.status, 201, th.text);
        const slug = JSON.parse(th.text).thread.slug;
        assert.strictEqual((await send('GET', `/forum/general/${slug}`)).status, 200);
        const p = await send('POST', '/api/pastes', { json: { title: urls[5], content: `curl ${urls[5]}\n![x](${urls[2]})` } });
        assert.strictEqual(p.status, 201, p.text);
        assert.strictEqual((await send('GET', JSON.parse(p.text).url)).status, 200);
        await send('POST', `/api/pastes/${JSON.parse(p.text).slug}/comments`, { json: { message: `look ${urls[4]}` } });
        const f = new FormData();
        f.append('page_url', urls[6]);
        f.append('screenshot', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')], { type: 'image/png' }), 's.png');
        assert.strictEqual((await send('POST', '/api/pastes/screenshot', { body: f })).status, 201);
        const cth = JSON.parse((await send('POST', '/api/v1/comments/threads/resolve', { json: { ref: { service: 'community', type: 'paste', id: JSON.parse(p.text).slug } } })).text).thread;
        await send('POST', `/api/v1/comments/threads/${cth.id}/comments`, { json: { message: `![x](${urls[2]}) ${urls[4]}` } });
        await t.db.prepare("UPDATE spaces SET created_by = ? WHERE slug = 'general'").run(u.subject_id);
        await send('PUT', '/api/v1/spaces/general/chat-room', { json: { room: urls[7] } });
        const map = await send('POST', '/api/v1/relay/mappings', { cookie: bossJwt, json: { space: 'general', webhook_url_ref: `${C}/hook` } });
        assert.strictEqual(map.status, 400, 'a mapping names a variable, never a URL');
        for (const page of ['/', '/pulse', '/api/v1/pulse', '/forum/general', '/feed.xml', '/forum/feed.xml', '/sitemap.xml']) await send('GET', page);
        await new Promise((r) => setTimeout(r, 200));
        assert.deepStrictEqual(hits, [], 'Community fetched a URL it was handed');
    });

    await t.close();
    await new Promise((r) => canary.close(r));
    done();
})();
