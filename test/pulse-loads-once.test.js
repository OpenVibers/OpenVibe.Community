'use strict';
/**
 * Two faults Host's browser check found (12-29), signed out:
 *  - "scripts" on /pulse: /shared/items.js went out twice: bare from the shared feed (pulse.js handed it
 *    '/shared/' + name) and versioned from the navbar. The page now names the versioned addresses on the
 *    feed's mount and pulse.js hands them to the feed, so both ask for the same address and it loads once.
 *  - "axe" color-contrast on /feed: the Search button drew white on the accent mixed with black, 2.6:1 under
 *    Frost's teal. It now takes the theme's strong accent and the ink made for it, in every built-in theme.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ovServe = require('openvibe-shared/serve');
const themes = require('openvibe-shared/builtin-themes');
const { pulsePage, FEED_SIBLINGS } = require('../server/render/pulse');

const root = path.join(__dirname, '..');
const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

(async () => {
    // ── /pulse: the feed asks for the same address the navbar does ──
    const html = pulsePage({ items: [] });
    const attr = /<div id="ov-pulse-feed" data-ov-feed data-ov-sibling="([^"]*)">/.exec(html);
    assert.ok(attr, 'the feed\'s mount names the shared files\' addresses');
    const named = JSON.parse(unescape(attr[1]));
    for (const name of FEED_SIBLINGS) assert.strictEqual(named[name], ovServe.url(name), `${name}: this site's pinned, versioned copy`);
    assert.ok(FEED_SIBLINGS.includes('items.js') && FEED_SIBLINGS.includes('items.css'));

    // The navbar loads items.js at /shared/items.js?v=<its SIBLING_REV>: the page must name that same address.
    const navbar = fs.readFileSync(require('openvibe-shared/files').path('navbar.js'), 'utf8');
    const rev = /'items\.js': '([a-f0-9]+)'/.exec(navbar);
    assert.ok(rev, 'navbar.js names the items.js version it loads');
    assert.strictEqual(named['items.js'], `/shared/items.js?v=${rev[1]}`, 'the feed and the navbar ask for one address');

    // pulse.js hands those addresses to the shared feed (run in a small stand-in page).
    let opts = null;
    const mount = { getAttribute: (k) => (k === 'data-ov-sibling' ? unescape(attr[1]) : null) };
    const sandbox = {
        window: { OpenVibeHome: { feed: (el, o) => { opts = o; return {}; } } },
        document: { cookie: '', getElementById: (id) => (id === 'ov-pulse-feed' ? mount : id === 'ov-pulse-seed' ? { textContent: '[]' } : null) },
        fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve(null) }),
        setTimeout: (fn) => setTimeout(fn, 0),
        Promise,
    };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'public', 'js', 'pulse.js'), 'utf8'), sandbox);
    for (let i = 0; i < 20 && !opts; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(opts, 'pulse.js mounts the shared feed');
    for (const name of FEED_SIBLINGS) assert.strictEqual(opts.sibling(name), named[name], `the feed fetches ${name} at the page's address`);
    assert.strictEqual(opts.sibling('ov-other.js'), '/shared/ov-other.js', 'a file the page does not name keeps the plain address');
    console.log('pulse-loads-once: /pulse hands the feed the navbar\'s versioned addresses: passed');

    // ── /feed: the Search button reads in every built-in theme (axe color-contrast, 4.5:1) ──
    const css = fs.readFileSync(path.join(root, 'public', 'css', 'community.css'), 'utf8');
    const rule = /\n\.feed-find button \{([^}]*)\}/.exec(css);
    assert.ok(rule, 'community.css styles the feed\'s Search button');
    const decl = (prop) => (new RegExp(`(?:^|;)\\s*${prop}:\\s*([^;]+)`).exec(rule[1]) || [])[1];
    const hex = (s) => { const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(s).trim()); if (!m) return null; const h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]; return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
    // A colour the rule draws, with the theme's tokens: var(--x, fallback), a hex, or color-mix(in srgb, A p%, B).
    function resolve(value, tokens) {
        const v = String(value).trim();
        const vr = /^var\((--[a-z0-9-]+)\s*(?:,\s*(.+))?\)$/i.exec(v);
        if (vr) return tokens[vr[1]] ? resolve(tokens[vr[1]], tokens) : vr[2] ? resolve(vr[2], tokens) : null;
        const mix = /^color-mix\(in srgb,\s*(.+?)\s+(\d+)%,\s*(.+)\)$/i.exec(v);
        if (mix) { const [a, b, p] = [resolve(mix[1], tokens), resolve(mix[3], tokens), Number(mix[2]) / 100]; return a && b ? a.map((x, i) => Math.round(x * p + b[i] * (1 - p))) : null; }
        return hex(v);
    }
    const list = Array.isArray(themes.BUILTIN_THEMES) ? themes.BUILTIN_THEMES : Object.values(themes.BUILTIN_THEMES);
    assert.ok(list.length > 10, 'the built-in themes are there to check');
    const fallback = { '--accent': '#3b82f6', '--on-accent': '#ffffff' };   // community.css :root, before a theme loads
    const low = [];
    for (const [slug, tokens] of [['(no theme yet)', fallback], ...list.map((t) => [t.slug, themes.deriveTokens(t.variables || {}, t.mode)])]) {
        const bg = resolve(decl('background'), tokens);
        const ink = resolve(decl('color'), tokens);
        assert.ok(bg && ink, `${slug}: the button's colours resolve`);
        const ratio = themes.contrast(bg, ink);
        if (ratio < 4.5) low.push(`${slug} ${ratio.toFixed(2)}:1`);
    }
    assert.deepStrictEqual(low, [], 'the Search button\'s label reads at 4.5:1 or better');
    console.log('pulse-loads-once: the feed\'s Search button reads in every theme: passed');
})().catch((err) => { console.error(err); process.exit(1); });
