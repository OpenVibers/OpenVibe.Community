'use strict';

/**
 * What Community tells crawlers, feed readers and language models: the robots.txt disallow set,
 * the /llms.txt and /llms-full.txt sections, the sitemap rows (cached ~1h) and the feed items.
 * Only data lives here; openvibe-shared/seo writes every format (server/app.js, server/forum/routes.js).
 */
const config = require('./config');
const catalog = require('./pastes/catalog');
const source = require('./pastes/source');
const { abs } = require('./render/layout');
const { spacePath, threadPath } = require('./forum/paths');
const { isoDate, clean } = require('./render/jsonld');
const { canonicalSlug } = require('./pastes/url');
const { pasteIndexable } = require('./pastes/indexable');

const SITEMAP_TTL_MS = 60 * 60 * 1000;
const SITEMAP_PASTES = 10000;   // a sitemap file holds 50,000; the newest ten thousand public pastes are plenty

/**
 * The public pastes people wrote, newest first, as search should know them. Never throws: a store problem lists none.
 * out.complete: every public paste was read (false when the list stopped at SITEMAP_PASTES or on a store problem).
 */
async function indexablePastes() {
    const out = [];
    out.complete = false;
    try {
        for (let offset = 0; offset < SITEMAP_PASTES; offset += 200) {
            const page = await source.listPastes({ limit: 200, offset });
            const rows = (page && page.pastes) || [];
            for (const p of rows) if (pasteIndexable(p)) out.push(p);
            if (rows.length < 200) { out.complete = true; break; }
        }
    } catch (err) { console.warn('[Discovery] public pastes for the sitemap:', err.message); }
    return out;
}

/** The newest of these dates as ISO, or undefined: dates of mixed forms ('YYYY-MM-DD HH:MM:SS', ISO) compare as times. */
function newestDate(dates) {
    return dates.map(isoDate).filter(Boolean).sort().pop() || undefined;
}
/** A paste's last change: the later of made and edited. A thread's: its last activity (a reply bumps it). */
const pasteChanged = (p) => newestDate([p.created_at, p.updated_at]);
const threadChanged = (t) => newestDate([t.created_at, t.last_activity_at]);
/** A newest date asked of the store when the rows read cannot say it; a failed ask adds nothing. */
async function ask(fn) {
    try { return fn ? await fn() : null; } catch (err) { console.warn('[Discovery] newest date for the sitemap:', err.message); return null; }
}
const ROBOTS_DISALLOW = ['/api/', '/auth/', '/my', '/new', '/forum/*/new', '/*?sso='];
const SUMMARY = 'The discussion side of the OpenVibe network: pastes (text and screenshots), forums with threads, and the Pulse feed of what is happening across the network.';
const CONTENT_LABELS = 'Pastes made by the OpenVibe AI (moments caught from live streams) carry origin "ai" and are labelled as AI-generated; everything else was written by people.';
// A path with a variable is a route to call, not a page to fetch. It is written as code, never as a Markdown link,
// so an agent (or a link checker doing a GET) does not ask the server for the literal {slug} address.
const API_ROUTES = 'API routes with a variable in the path are code, not pages to fetch:\n'
    + '- `PUT /api/v1/paste/{slug}/share` with {"audience":"people","members":[{"name":"@maticus","role":"viewer"}]}\n'
    + '- `POST /api/v1/paste/{slug}/share/transfer/{accept,decline,cancel}` with {"transfer_id":"<uuid>"} as the recipient (accept, decline) or the owner (cancel)';

/** The public command line: collections people may read without sign-in, plus the home Markdown twin. */
function commandLine() {
    const u = String(config.baseUrl).replace(/\/+$/, '');
    return `## Command line

Public pastes, spaces, threads and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${u}/api/pastes?limit=5" | jq '.pastes | map({slug, title})'
curl -fsS "${u}/api/v1/spaces" | jq '.spaces | map(.slug)'
curl -fsS "${u}/api/v1/spaces/general/threads?limit=5" | jq '.threads | map({slug, title})'
curl -fsS -H "Accept: text/markdown" "${u}/" | head -20
\`\`\``;
}

// The forum service (server/forum/service.js), when the app has one: threads join the sitemap,
// the feeds and /llms-full.txt.
let _forum = null;
function useForum(forum) { _forum = forum || null; resetCaches(); }
// The AI training reader (server/identity/ai-training.js), when it is on: /llms-full.txt leaves out the people who said no.
let _aiTraining = null;
function useAiTraining(reader) { _aiTraining = reader || null; }

// ── llms.txt / llms-full.txt (llmstxt.org) ───────────────────
function llmsSections() {
    const u = config.baseUrl;
    return {
        sections: [
            { title: 'Browse', links: [
                { title: 'OpenVibe.Community', url: `${u}/`, note: 'pastes, forum and network activity' },
                { title: 'Pastes', url: `${u}/pastes`, note: 'public pastes, newest first (?type=pastes|images|all, ?sort=views, ?lang=<language>)' },
                { title: 'Forum', url: `${u}/forum`, note: 'open discussion forums and their threads', html: true },
                { title: 'Pulse', url: `${u}/pulse`, note: 'network activity', html: true },
            ] },
            // The API is a primary entry for an agent, not something to skip.
            { title: 'API', links: [
                { title: 'OpenAPI 3.1 document', url: `${u}/openapi.json`, note: 'every /api route, with its fields' },
                { title: 'Agent descriptor', url: `${u}/.well-known/agent.json`, note: 'what this site tells an agent about itself' },
                { title: 'MCP servers', url: `${u}/.well-known/mcp.json`, note: 'the OpenVibe network MCP server' },
                { title: 'The OpenVibe network for agents', url: 'https://openvibe.network/agents', note: 'every site and tool, MCP tools and CLI recipes' },
            ] },
            // Sharing (design 2026-11-06): one audience and a transfer, from the page or from an agent. The two
            // routes with a {slug} are code in the llms.txt details, not links (API_ROUTES).
            { title: 'Sharing a paste', links: [
                { title: 'Who can open a paste', url: `${u}/docs/sharing`, note: 'Everyone, anyone with the link, specific people (@names), only me; transfer ownership to a person' },
                { title: 'Make a paste only two people can open, and offer it, in one call', url: `${u}/api/pastes`,
                    note: `curl -X POST -H 'Authorization: Bearer $TOKEN' -H 'Content-Type: application/json' ${u}/api/pastes -d '{"content":"the notes","audience":"people","members":["@maticus"],"transfer_to":"@maticus","keep_access":false}'` },
            ] },
            // Agents posting for their person (12-17, M20): the post is the person's, labelled "via <agent>".
            { title: 'Posting for a person', links: [
                { title: 'Post as your person, through your agent', url: `${u}/api/v1/spaces`,
                    note: `curl -X POST -H 'Authorization: Bearer $AGENT_TOKEN' -H 'Content-Type: application/json' -H 'X-OV-Origin: agent' ${u}/api/v1/spaces/general/threads -d '{"title":"Hello","body":"..."}' — the thread belongs to the person your token acts for and is labelled "via <agent name>"; replies take POST /api/v1/spaces/{space}/threads/{slug}/posts, comments POST /api/v1/comments/threads/{id}/comments. The same limits and moderation as the person; they revoke you from their OpenVibe account` },
            ] },
            // Locked pastes (Locker design 2026-11-06): sealed in the browser, never readable by us.
            { title: 'Locked pastes', links: [
                { title: 'Locked pastes on OpenVibe Community', url: `${u}/docs/locked-pastes`,
                    note: 'people, password and link locks; the envelope format; the agent path with openvibe-sdk/locker' },
            ] },
        ],
        optional: [
            { title: 'Sitemap', url: `${u}/sitemap.xml` },
            { title: 'Feeds', url: `${u}/feed.xml`, note: `RSS, Atom (${u}/feed.atom) and JSON Feed (${u}/feed.json) for newest public posts` },
            { title: 'Latest pastes (RSS)', url: `${u}/feed.xml` },
            { title: 'Latest threads (RSS)', url: `${u}/forum/feed.xml` },
            { title: 'Full text for language models', url: `${u}/llms-full.txt` },
        ],
    };
}

/**
 * Whose words the crossposts among `threads` copied (forum.crosspostAuthors), for the dataset: Map String(id) → [subject],
 * or → null for a crosspost whose chain could not be read. That one is a no and stays out; one such chain does not take
 * the whole file down, so the batch failing is asked again one crosspost at a time. Nothing is read while the switch is off.
 */
async function copiedVoices(threads) {
    if (!_aiTraining) return new Map();
    try { return await _forum.crosspostAuthors(threads); } catch { /* below, one by one */ }
    const out = new Map();
    for (const t of threads.filter((x) => x && x.crosspost_of != null)) {
        try { for (const [id, people] of await _forum.crosspostAuthors([t])) out.set(id, people); } catch { out.set(String(t.id), null); }
    }
    return out;
}

/** The latest public threads and text pastes in full (no NSFW, no burn-after-read, nothing gated). */
async function llmsFullSections() {
    const { markdownToText } = require('./render/markdown');
    const sections = [
        // Recipes first so the 512 KiB truncation drops pages, never the command line.
        { title: 'Command line', pages: [{ title: 'curl and jq recipes', url: abs('/llms.txt'), text: commandLine().replace(/^## Command line\n\n/, '') }] },
        { title: 'Content labels', pages: [{ title: 'Who wrote what', url: '/', text: CONTENT_LABELS }] },
    ];
    const { datasetFilter } = require('./identity/ai-training');
    // Everything is read first, then whose words it all is goes to Network once, right before anything is left out: a
    // person who says no while the pastes are still being read is not let in through a thread list chosen before.
    let recent = [], copied = new Map();
    if (_forum) {
        recent = await _forum.recentPublic({ limit: 50 });
        // The opening post is the thread author's words (a crosspost's also the words it copied, forum.crosspostAuthors).
        copied = await copiedVoices(recent);
    }
    const voices = (t) => [t.author_subject, ...(copied.get(String(t.id)) || [])];
    const pastes = (await catalog.latest(30)).filter((p) => !Number(p.is_nsfw) && !Number(p.burn_after_read) && p.type !== 'screenshot');
    const found = (await Promise.all(pastes.map((p) => source.publicForDiscovery(p.slug)))).filter(Boolean);
    const may = await datasetFilter(_aiTraining, [...recent.flatMap(voices), ...found.map((p) => p.owner_subject)]);
    if (_forum) {
        // A thread with anyone in it who said no to AI training is left out, and so is a crosspost whose chain could not be read.
        const threads = recent.filter((t) => copied.get(String(t.id)) !== null && voices(t).every((s) => may(s)));
        sections.push({ title: 'Latest threads', pages: threads.map((t) => ({
            title: `${t.title} (${t.space_name})`, url: abs(threadPath(t.space_slug, t.slug)), text: markdownToText(t.opening, Infinity),
        })) });
    }
    sections.push({ title: 'Latest pastes', pages: found.filter((p) => may(p.owner_subject)).map((p) => ({
        title: p.title || 'Untitled', url: abs(`/p/${p.canonical_slug || require('./pastes/url').canonicalSlug(p)}`), text: String(p.content || ''),
    })) });
    sections.push({ title: 'Posting for a person', pages: [{ title: 'How agents post for a person', url: '/llms.txt',
        text: 'An assistant the person authorized (their ChatGPT, Claude, dot or OpenVibe agent token) posts as that person: send the write with the token Network issued for it and the header X-OV-Origin: agent (a first-party service also names the person in X-OV-Subject; an agent or delegated token already carries who it acts for). Forum threads: POST /api/v1/spaces/{space}/threads {"title","body"}; replies: POST /api/v1/spaces/{space}/threads/{slug}/posts {"body"}; comments: POST /api/v1/comments/threads/{id}/comments {"message"} after resolving the thread. Every agent-made post or comment is labelled "via <agent name>" in the page, its Markdown twin and the JSON, and belongs to the person. The person\'s limits and the forum\'s moderation apply in full, counted against the person and the agent both. The person revokes the agent from their OpenVibe account (Apps and agents on OpenVibe.Network) and its posting stops at once. Readers can leave agent-made threads out with ?origin=user on a space\'s thread list.' }] });
    // Sharing (design 2026-11-06): the four audiences, the transfer, and the curls an agent uses.
    sections.push({ title: 'Sharing a paste', pages: [{ title: 'Sharing a paste', url: '/docs/sharing',
        text: require('fs').readFileSync(require('path').join(__dirname, '..', 'docs', 'sharing.md'), 'utf8') }] });
    return sections;
}

// ── sitemap.xml rows (cached ~1h) ────────────────────────────
let _sitemap = null, _sitemapAt = 0;
async function buildSitemapRows() {
    const rows = [];
    // A page with nothing dated on it carries no lastmod at all (never null).
    const add = (loc, lastmod, changefreq, priority) => rows.push({ loc: abs(loc), ...(lastmod ? { lastmod } : {}), changefreq, priority });
    // A list page carries the date of its newest change (the owner, 12-27: a changed page has a new lastmod): the newest
    // over every row read, not the first row, since pastes list pinned first and threads by creation, so an edit of an
    // older paste or a reply in an older thread changes the page too. When the rows read are not all of them, the store
    // is asked for its newest change (one indexed read). Only what an anonymous reader is shown counts.
    const THREADS = 1000;
    const pastes = await indexablePastes();
    const newestPaste = newestDate([...pastes.map(pasteChanged), pastes.complete ? null : await ask(source.newestPublicChange)]);
    const threads = _forum ? await _forum.recentPublic({ limit: THREADS }) : [];
    const newestThread = _forum ? newestDate([...threads.map(threadChanged), threads.length < THREADS ? null : await ask(_forum.newestPublicActivity && (() => _forum.newestPublicActivity()))]) : undefined;
    const newest = newestDate([newestPaste, newestThread]);
    add('/', newest, 'hourly', '1.0');
    add('/pastes', newestPaste, 'hourly', '0.8');
    add('/feed', newestPaste, 'hourly', '0.8');
    add('/pastes?sort=views', newestPaste, 'daily', '0.5');
    // 12-15: every public paste a person wrote (server/pastes/indexable.js), newest first, up to SITEMAP_PASTES. Read
    // anonymously, so nothing unlisted or private can be listed.
    for (const p of pastes) add(`/p/${p.canonical_slug || canonicalSlug(p)}`, pasteChanged(p), 'weekly', '0.6');
    if (_forum) {
        add('/forum', newestThread, 'hourly', '0.8');
        add('/pulse', newestThread, 'hourly', '0.5');
        for (const s of await _forum.publicSpaces()) add(spacePath(s.slug), newestDate([s.last_activity_at]), 'hourly', '0.7');
        for (const t of threads) add(threadPath(t.space_slug, t.slug), threadChanged(t), 'daily', '0.6');
    }
    return rows;
}
/** The sitemap rows, rebuilt at most hourly; a failed rebuild keeps serving the last good rows. */
async function sitemapRows() {
    if (!_sitemap || Date.now() - _sitemapAt > SITEMAP_TTL_MS) {
        try { _sitemap = await buildSitemapRows(); _sitemapAt = Date.now(); }
        catch (e) { console.warn('[SEO] sitemap build failed:', e.message); if (!_sitemap) throw e; }
    }
    return _sitemap;
}

// ── Feed items (openvibe-shared/seo feedXml, 2.5.0 item shape) ──
/** The latest public pastes for /feed.xml and /feed.atom (newest 50). */
async function pasteFeedItems() {
    return (await catalog.latest(50)).filter((p) => !Number(p.is_nsfw)).map((p) => {
        const url = abs(`/p/${p.canonical_slug || require('./pastes/url').canonicalSlug(p)}`);
        const shot = p.type === 'screenshot';
        const description = shot ? 'A screenshot shared on OpenVibe.Community.' : clean(p.content || '', 300);
        // JSON Feed keeps the paste's original line breaks and indentation as plain text; RSS/Atom keep the collapsed
        // description they already served. The item identity is the immutable row id: it survives legacy public-id
        // assignment and title/content edits, while the link carries the current canonical address. Never the stored
        // slug: it is the access key of a link-only paste, and a paste made link-only later keeps it (server/sharing.js).
        const raw = String(p.content || '');
        const jsonText = shot ? description : (raw.length > 300 ? `${raw.slice(0, 299)}…` : raw);
        const stableId = p.id != null && p.id !== '' ? `urn:openvibe.community:paste:${p.id}` : null;
        return { title: p.title || 'Untitled', link: url, guid: url, ...(stableId ? { stableId } : {}), description, content: description, jsonText,
            author: p.display_name || p.username || 'Anonymous', published: isoDate(p.created_at), updated: isoDate(p.updated_at || p.created_at),
            voice: p.owner_subject || null };   // whose words: for the AI training signal, stripped before the feed is built
    });
}

/** Threads (forum.recentPublic rows) for /forum/feed.xml and /forum/:space/feed.xml. */
function threadFeedItems(threads) {
    const { markdownToText } = require('./render/markdown');
    return threads.map((t) => {
        const url = abs(threadPath(t.space_slug, t.slug));
        const description = markdownToText(t.opening, 300);
        return { title: t.title, link: url, guid: url, description, content: description,
            author: undefined, published: isoDate(t.created_at), updated: isoDate(t.last_activity_at || t.created_at) };
    });
}

/** A thread's newest posts for /forum/:space/:slug/feed.xml (opening post and replies). */
function postFeedItems(space, thread, posts) {
    const { markdownToText } = require('./render/markdown');
    return posts.map((p) => {
        const url = abs(`${threadPath(space.slug, thread.slug)}#post-${p.id}`);
        const description = markdownToText(p.body_markdown || '', 300);
        return { title: p.is_opening ? thread.title : `Re: ${thread.title}`, link: url, guid: url, description, content: description,
            author: undefined, published: isoDate(p.created_at), updated: isoDate(p.updated_at || p.created_at) };
    });
}

function resetCaches() { _sitemap = null; _sitemapAt = 0; }

module.exports = { ROBOTS_DISALLOW, SUMMARY, CONTENT_LABELS, API_ROUTES, commandLine, llmsSections, llmsFullSections, sitemapRows, pasteFeedItems, threadFeedItems, postFeedItems, useForum, useAiTraining, resetCaches };
