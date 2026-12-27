'use strict';

/**
 * Page shell — every page on the site is server-rendered through openvibe-shared/shell: full <head>
 * SEO (description, canonical, robots, Open Graph, Twitter card, JSON-LD and the ai-summary page
 * summary), the shared OpenVibe Frame (theme-loader first so there is no flash, navbar.js +
 * footer.js from the Network, the SSR footer), plus this site's small stylesheet and its
 * progressive script.
 */
const crypto = require('crypto');
const ovServe = require('openvibe-shared/serve');
const shell = require('openvibe-shared/shell');
const seo = require('openvibe-shared/seo');
const appIcon = require('openvibe-shared/app-icon');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const social = require('openvibe-shared/social');
const { escapeHtml } = require('./highlight');

const SITE_NAME = 'OpenVibe.Community';
const NETWORK_URL = 'https://openvibe.network';
const DEFAULT_DESCRIPTION = 'Free online pastebin and community forums: share code snippets, logs and screenshots by link, and talk in public threads. No account needed to read.';
// The site's content-hashed share card (openvibe-shared/social), served from this site's own /shared copy.
const DEFAULT_OG_IMAGE = `${config.baseUrl}${social.url('community')}`;

// Content-hashed asset URLs so browsers and nginx can cache them for a year and still pick up
// every deploy (the same scheme Live uses in server/web/assets.js).
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const _hashes = new Map();
function assetVersion(rel) {
    if (_hashes.has(rel)) return _hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('md5').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* */ }
    if (config.isProduction) _hashes.set(rel, v);
    return v;
}
function asset(rel) { return `/${rel}?v=${assetVersion(rel)}`; }

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in place only
// between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

const abs = (p) => (/^https?:\/\//i.test(p) ? p : `${config.baseUrl}${p.startsWith('/') ? '' : '/'}${p}`);

// openvibe-shared/seo cuts descriptions at 160 characters on a word; a longer one loses whole
// trailing sentences here first, so a cut never leaves half a phrase ("… Free…").
const DESCRIPTION_MAX = 160;
function fitDescription(text) {
    if (text.length <= DESCRIPTION_MAX) return text;
    let out = '';
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
        const next = out ? `${out} ${sentence}` : sentence;
        if (next.length > DESCRIPTION_MAX) break;
        out = next;
    }
    return out || text;
}

function navbarInit(opts) {
    const cfg = {
        service: 'community',
        apiBase: NETWORK_URL,
        links: [
            // The product's own places: the main ones carry an icon (phones get them as the bottom tab bar), the rest fold
            // into the navbar's More (Shared 4.22). Search is the navbar's magnifier; What shipped is the footer's.
            { label: 'Forum', href: '/forum', icon: 'chat', active: opts.active === 'spaces' },
            { label: 'Pastes', href: '/pastes', icon: 'clipboard', active: opts.active === 'pastes' },
            { label: 'Pulse', href: '/pulse', icon: 'zap', active: opts.active === 'pulse' },
            { label: 'New paste', href: '/new', icon: 'plus', active: opts.active === 'new' },
        ],
        appBar: true,   // phones: the four places as the bottom tab bar (Shared 4.20)
        search: { page: '/search', label: 'OpenVibe.Community' },   // the magnifier offers this site's own search first
        menu: { after: [{ label: 'My pastes', href: '/my', icon: 'clipboard' }] },
        history: { type: opts.historyType || 'page', title: opts.historyTitle || opts.title, image_url: opts.historyImage || null, private: !!opts.historyPrivate, mature: !!opts.historyMature },
        silentLogin: `${config.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        loginUrl: '/auth/login?next={path}',           // filled from the current page (boost moves between pages)
        logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
        notificationsRealtime: true,             // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
    };
    return cfg;
}

function footerInit(opts) {
    return {
        service: 'community',
        variant: opts.footerVariant || 'full',
        mount: '#ov-footer',
        brandName: SITE_NAME,
        updates: '/updates',   // the footer's "shipped X ago" line and Updates link open this site's log
        tagline: 'Community-run and open source. Free speech within the rules — the people of OpenVibe.',
        legalBase: config.liveUrl,
        links: [{
            heading: 'Community',
            items: [
                { name: 'Pastes', url: '/pastes' },
                { name: 'Forum', url: '/forum' },
                { name: 'Pulse', url: '/pulse' },
                { name: 'New paste', url: '/new' },
                { name: 'My pastes', url: '/my' },
                { name: 'Roadmap', url: '/forum/roadmap' },
                { name: 'Developer API & llms.txt', url: '/llms.txt' },
                { name: 'Source code', url: 'https://github.com/OpenVibers/OpenVibe.Community' },
            ],
        }],
    };
}

/**
 * The item a page shows, on its <main> (openvibe-shared 4.532.0 ov-views.js): data-ov-view-open="service:kind:id" with
 * its site and creator. Shared opens it once, again only for another item, also after a Boost swap (which copies
 * <main>'s attributes), and stops it when the page is left. No ref, no attribute: a page that is not public opens nothing.
 */
function viewOpenAttrs(ref) {
    if (!ref || !ref.service || !ref.kind || ref.id == null || ref.id === '') return '';
    let out = ` data-ov-view-open="${escapeHtml(`${ref.service}:${ref.kind}:${ref.id}`)}"`;
    if (ref.site) out += ` data-ov-view-site="${escapeHtml(ref.site)}"`;
    if (ref.creator) out += ` data-ov-view-creator="${escapeHtml(ref.creator)}"`;
    return out;
}

/**
 * @param {object} o
 *   title, description, canonicalPath, robots ('index,follow'), ogType ('website'|'article'),
 *   ogImage, imageAlt, jsonLd (array), alternates ([{ hreflang, href }]), body (main HTML), active ('home'|'pastes'|'spaces'|'pulse'|'new'|'my'),
 *   feeds ([{ title, href }] RSS alternates; default: the latest-pastes RSS and Atom feeds via seo.feedLinkTags),
 *   historyType ('page'|'paste'), historyTitle, footerVariant ('full'|'compact'), bodyClass,
 *   styles (Shared stylesheets by name, linked before community.css so this site's rules win: ['showcase.css']),
 *   pageCss (this site's own stylesheets for one page, linked after community.css: ['modlog.css']),
 *   scripts (Shared scripts by name, loaded before community.js so it can use them: ['ov-upload.js']),
 *   published/modified (ISO, for article:*), noFrame (error pages during outages),
 *   openView (the one public item the page shows, { service, kind, id, site, creator }: data-ov-view-open on <main>)
 */
function renderPage(o) {
    const description = fitDescription((o.description || DEFAULT_DESCRIPTION).replace(/\s+/g, ' ').trim().slice(0, 300));
    const canonical = abs(o.canonicalPath || '/');
    const nav = navbarInit(o);
    const foot = footerInit(o);
    const feedTags = o.feeds
        ? o.feeds.map((f) => `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(f.title)}" href="${escapeHtml(f.href)}">`)
        : seo.feedLinkTags({ rss: '/feed.xml', atom: '/feed.atom', json: '/feed.json', title: `${SITE_NAME} — latest pastes` }).split('\n');
    const image = o.ogImage || DEFAULT_OG_IMAGE;

    // shell.page writes the document, the SEO head and ai-summary, the theme-loader, navbar.js/footer.js
    // with the navbar init, the noscript nav and the SSR footer; the rest of the head is this site's own.
    const html = shell.page({
        firstPaint: true,
        name: SITE_NAME, service: 'community', lang: 'en',
        title: o.title || 'Free Pastebin & Community Forums · OpenVibe.Community',
        titleSuffix: o.title ? ` · ${SITE_NAME}` : undefined,
        siteName: SITE_NAME, description, canonical, robots: o.robots || 'index,follow',
        type: o.ogType || 'website', image, imageAlt: o.imageAlt,
        jsonLd: o.jsonLd, alternates: o.alternates,
        // The page names its Markdown twin (openvibe-shared/agent-layer) in the head; only pages whose
        // twin is mounted set o.agentLayer (the home, /pastes and a paste).
        agentLayer: !!o.agentLayer && !!canonical,
        // false: someone whose words are on the page said no to AI training (noai, noimageai in robots).
        ...(Object.prototype.hasOwnProperty.call(o, 'train') ? { train: o.train } : {}),
        summary: description, url: canonical, updated: o.modified,
        navbar: nav, home: '/', navLinks: nav.links.map(({ label, href }) => ({ label, href })),
        footer: { service: 'community', variant: 'auto', path: o.canonicalPath, updates: '/updates' },   // full on the front page only (Shared 4.19)
        head: [
            o.published ? `<meta property="article:published_time" content="${escapeHtml(o.published)}">` : '',
            o.modified ? `<meta property="article:modified_time" content="${escapeHtml(o.modified)}">` : '',
            appIcon.headTags({ site: 'community', iconBase: '/assets' }),
            // The shared card is 1200×630; a page's own image carries its own dimensions.
            image === DEFAULT_OG_IMAGE ? '<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">' : '',
            ...feedTags,
            ...(o.styles || []).map((name) => `<link rel="stylesheet" href="${ovServe.url(name)}">`),
            ...(o.inlineStyles || []).map((css) => `<style>${css}</style>`),
            `<link rel="stylesheet" href="${asset('css/community.css')}">`,
            ...(o.pageCss || []).map((name) => `<link rel="stylesheet" href="${asset(`css/${name}`)}">`),
            ...(() => { const list = [...(o.scripts || [])]; if (o.openView && !list.includes('ov-views.js')) list.unshift('ov-views.js'); return list; })().map((name) => `<script src="${ovServe.url(name)}" defer></script>`),
            `<script src="${asset('js/community.js')}" defer></script>
            <script src="${asset('js/composer.js')}" defer></script>`,
            // openvibe-shared items.js + items.css: community.js loads them only on a page that shows someone.
            `<meta name="ov-items" content="${escapeHtml(ovServe.url('items.js'))} ${escapeHtml(ovServe.url('items.css'))}">`,
            // openvibe-shared kit-web.js (rails' arrows, card menus, copy buttons): community.js loads it only on a page
            // that draws the kit's pieces, so every page keeps the same scripts and boost still swaps between them.
            `<meta name="ov-kit" content="${escapeHtml(ovServe.url('kit-web.js'))}">`,
            `<meta name="ov-boost" content="community@${escapeHtml(RELEASE)}">`,
            `<script src="${ovServe.url('boost.js')}" data-main="#main" defer></script>`,
        ].filter(Boolean).join('\n'),
        bodyClass: o.bodyClass,
        bodyAttributes: { 'data-page': o.active || 'page' },
        body: `<div id="navbar-mount"></div>
<main id="main" class="page"${viewOpenAttrs(o.openView)}>
${o.body || ''}
</main>
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer: foot }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* the SSR footer stays */ }
});
</script>`,
    });
    return html;
}

/**
 * Copy a page's noindex rule into an X-Robots-Tag response header (Google's 2026-10-26 UGC
 * guidance asks for both a robots meta tag and the header on link-shared content). Called before
 * send, so clients that never parse the head see it too. The value mirrors the meta tag
 * ('noindex', 'noindex,nofollow'), so both say the same thing.
 */
function setRobotsHeader(res, html) {
    const tag = /<meta[^>]*\bname=["']robots["'][^>]*>/i.exec(String(html || ''));
    const content = tag && /\bcontent=["']([^"']*)["']/i.exec(tag[0]);
    if (content && /(?:^|[\s,;])noindex(?:[\s,;]|$)/i.test(content[1])) res.set('X-Robots-Tag', content[1].replace(/\s+/g, ''));
}

module.exports = { renderPage, asset, assetVersion, abs, setRelease, SITE_NAME, DEFAULT_DESCRIPTION, DEFAULT_OG_IMAGE, setRobotsHeader };
