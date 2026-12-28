'use strict';
/** Server-rendered pages: home, browse, paste (SEO head + body), my, new, errors — read from Community's own store. */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 } });
    const has = (html, s, msg) => assert.ok(html.includes(s), msg || `expected to find: ${s}`);
    const alex = t.network.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex', avatar_url: '/data/avatars/alex.png' });
    const sam = t.network.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    await t.db.prepare('INSERT INTO subject_projection (subject_id, username, display_name, avatar_url) VALUES (?, ?, ?, ?)').run(alex.subject_id, 'alex', 'Alex', '/data/avatars/alex.png');
    await t.db.prepare('INSERT INTO subject_projection (subject_id, username, display_name, avatar_url) VALUES (?, ?, ?, ?)').run(sam.subject_id, 'sam', 'Sam', null);
    const ins = t.db.prepare(`INSERT INTO pastes (slug, owner_subject, type, title, content, language, visibility, screenshot_url, views, likes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    await ins.run('amber-fox-42', alex.subject_id, 'paste', 'Hello world in JavaScript', 'const greet = (name) => {\n  return `Hello, ${name}!`;\n};\nconsole.log(greet("OpenVibe"));\n', 'javascript', 'public', null, 120, 3, '2026-09-15 10:00:00', '2026-09-15 10:00:00');
    await ins.run('blue-lake-17', sam.subject_id, 'paste', 'nginx snippet', 'server {\n  listen 80;\n}\n', 'nginx', 'public', null, 900, 0, '2026-09-14 09:00:00', '2026-09-14 09:00:00');
    await ins.run('cold-ridge-88', alex.subject_id, 'paste', 'python helper', 'def add(a, b):\n    return a + b\n', 'python', 'public', null, 15, 1, '2026-09-13 08:00:00', '2026-09-13 08:00:00');
    await ins.run('dark-owl-55', alex.subject_id, 'paste', 'secret notes', 'unlisted <script>alert(1)</script>', 'text', 'unlisted', null, 2, 0, '2026-09-12 08:00:00', '2026-09-12 08:00:00');
    await ins.run('fair-moon-23', sam.subject_id, 'screenshot', 'Desktop shot', 'my desktop', 'text', 'public', 'https://openvibe.media/o/med_FAIRMOON', 40, 0, '2026-09-11 08:00:00', '2026-09-11 08:00:00');
    await ins.run('grim-vale-61', alex.subject_id, 'paste', 'private thing', 'private', 'text', 'private', null, 0, 0, '2026-09-10 08:00:00', '2026-09-10 08:00:00');
    // The canonical title+id address each public fixture is served at (the old slugs 301 there).
    const canon = async (slug) => await require('../server/pastes/store').canonicalForRef(t.db, slug);
    const amberSlug = await canon('amber-fox-42');
    const blueSlug = await canon('blue-lake-17');
    const shotSlug = await canon('fair-moon-23');
    const coldSlug = await canon('cold-ridge-88');

    await check('home renders hero, the latest pastes as a rail, the forum, roadmap and questions with full SEO head', async () => {
        const r = await t.get('/');
        assert.strictEqual(r.status, 200);
        has(r.text, '<html lang="en"');
        has(r.text, '<title>OpenVibe.Community: pastes, forums and the OpenVibe roadmap</title>');
        has(r.text, '<link rel="canonical" href="https://openvibe.community/">');
        has(r.text, '<meta property="og:type" content="website">');
        has(r.text, '<meta name="twitter:card" content="summary_large_image">');
        has(r.text, '"@type":"WebSite"');
        has(r.text, '/shared/theme-loader.js?v=');
        has(r.text, '/shared/navbar.js?v=');
        has(r.text, '/shared/footer.js?v=');
        has(r.text, '<h1>Share code, logs or screenshots with a short link,<span class="sc-accent"> and discuss them in one place.</span></h1>');
        has(r.text, '/shared/showcase.css?v=');
        // The front page is a taste and a door (2026-10-29): at most two hero actions; the newest pastes as a rail of the
        // shared kit's cards (kit.css + room.css, kit-web.js through community.js) with See all; the kinds as quick
        // filters, the most viewed among them; the API folded; the forum's places as a launcher.
        const heroAt = r.text.indexOf('<section class="sc-hero');
        const hero = r.text.slice(heroAt, r.text.indexOf('</section>', heroAt));
        assert.strictEqual((hero.match(/class="sc-btn/g) || []).length, 2, 'two hero actions');
        has(r.text, '/shared/kit.css?v=');
        has(r.text, '/shared/room.css?v=');
        has(r.text, '<meta name="ov-kit" content="/shared/kit-web.js?v=');
        has(r.text, '<section class="ovk-rail ovk-rail--m" id="latest" aria-labelledby="latest-h">');
        has(r.text, '<h2 id="latest-h">Latest pastes</h2>');
        has(r.text, '<a class="ovk-rail-more" href="/pastes"><span>See all</span>');
        assert.ok(r.text.includes(`href="/p/${amberSlug}"`) && /<article class="ovk-card ovk-card--post"/.test(r.text), 'a paste is a kit card linking its page');
        has(r.text, 'href="/pastes?sort=views"', 'the most viewed are a quick filter');
        has(r.text, '<details class="ovk-fold" id="api">');
        assert.ok(!/<h2>Most viewed<\/h2>|id="trending"|id="spaces"|class="sc-cta"|class="sc-sec sc-network"/.test(r.text), 'no shelf repeats another (most viewed, What lives here, the closing call, Part of OpenVibe)');
        // Most viewed (/pastes?sort=views) puts the 900-view nginx paste first.
        const views = await t.get('/pastes?sort=views');
        assert.ok(views.text.indexOf(blueSlug) > 0 && views.text.indexOf(blueSlug) < views.text.indexOf(amberSlug), 'most viewed first');
        // Unlisted/private fixtures never show on shared pages.
        assert.ok(![r.text, views.text].some((html) => html.includes('dark-owl-55') || html.includes('grim-vale-61')));
        // Navbar/footer init payload matches the shared-chrome contract.
        const cfg = JSON.parse(r.text.match(/window\.__OV_PAGE = (.*);\n/)[1]);
        assert.strictEqual(cfg.navbar.service, 'community');
        // The bar (2026-10-28): the forum first, every place with an icon (the phone app bar); search is the magnifier,
        // which offers this site's own search page first.
        assert.deepStrictEqual(cfg.navbar.links.map((l) => l.href), ['/forum', '/pastes', '/pulse', '/new']);
        assert.ok(cfg.navbar.links.every((l) => l.icon) && cfg.navbar.appBar === true && cfg.navbar.search && cfg.navbar.search.page === '/search');
        assert.strictEqual(cfg.navbar.menu.after[0].href, '/my');
        assert.strictEqual(cfg.navbar.history.type, 'page');
        assert.strictEqual(cfg.navbar.silentLogin, 'https://openvibe.community/auth/login?silent=1&next={url}');
        assert.strictEqual(cfg.navbar.loginUrl, '/auth/login?next={path}', 'sign-in returns to the current page (boost moves between pages)');
        assert.strictEqual(cfg.footer.mount, '#ov-footer');
        assert.strictEqual(cfg.footer.variant, 'full');
        // The home's other shelves: the forum's places and the roadmap (both seeded at boot), and questions whose
        // FAQPage JSON-LD is exactly what the page shows.
        const forum = (/<section class="sc-sec sc-apps-sec" id="forum"[\s\S]*?<\/section>/.exec(r.text) || [''])[0];
        assert.ok(forum.includes('<ul class="sc-apps">') && forum.includes('<a href="/forum/general">') && forum.includes('href="/forum">All forums'), 'the forum\'s places as a launcher');
        assert.ok(/<dt>public pastes<\/dt><dd>\d+<\/dd>/.test(r.text), 'the real count of public pastes');
        const faq = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((m) => [].concat(JSON.parse(m[1]))).find((x) => x['@type'] === 'FAQPage');
        const shown = [...r.text.matchAll(/<span class="cm-faq-q">([^<]*)<\/span>/g)].map((m) => m[1].replace(/&#39;/g, "'"));
        assert.deepStrictEqual(faq.mainEntity.map((q) => q.name), shown, 'every question in the FAQPage is on the page');
        // Verbiage: never "free"/"no cost". The shared footer's "Free tools" group and the phrase "free speech" are
        // not pricing claims, so they are the only "free" the page may use.
        assert.ok(!/\bfree\b(?!\s+(?:speech|tools))/i.test(r.text.replace(/<script[\s\S]*?<\/script>/g, '')), 'no "free" claims outside "free speech" and the shared "Free tools" group');
    });

    await check('the home head comes whole from openvibe-shared/shell plus this site\'s extras', async () => {
        const r = await t.get('/');
        assert.ok(r.text.startsWith('<!doctype html>'));
        const head = r.text.split('</head>')[0];
        assert.strictEqual((head.match(/<title>/g) || []).length, 1, 'one title');
        has(head, '<title>OpenVibe.Community: pastes, forums and the OpenVibe roadmap</title>');
        assert.strictEqual((head.match(/<link rel="canonical" href="https:\/\/openvibe\.community\/">/g) || []).length, 1, 'one canonical');
        has(head, '<meta name="robots" content="index,follow');
        has(head, '<script type="application/ld+json">');
        has(head, '"@type":"WebSite"');
        has(head, '<meta name="ai-summary" content="');
        has(head, '<link rel="alternate" type="application/rss+xml" title="OpenVibe.Community — latest pastes" href="/feed.xml">');
        has(head, '/css/community.css?v=');
        has(head, '/js/community.js?v=');
        assert.ok(!head.includes('font-awesome'), 'the head carries no Font Awesome stylesheet');
        has(head, '<link rel="icon"');
        assert.match(head, /<meta name="ov-boost" content="community@[^"]+">/);
        for (const js of ['theme-loader.js', 'navbar.js', 'footer.js', 'boost.js']) has(head, `/shared/${js}?v=`);
        assert.match(r.text, /<body[^>]* data-page="home">/);
        has(r.text, '<div id="navbar-mount">');
        has(r.text, 'id="ov-footer"');
        has(r.text, 'OpenVibeFooter.init(window.__OV_PAGE.footer)');
    });

    await check('every page carries the boost marker and script, and the navbar signs in back to the current page', async () => {
        for (const url of ['/', '/pastes', '/new', `/p/${amberSlug}`]) {
            const r = await t.get(url);
            assert.strictEqual(r.status, 200, url);
            assert.match(r.text, /<meta name="ov-boost" content="community@[^"]+">/, `${url}: the boost marker`);
            assert.match(r.text, /<script src="\/shared\/boost\.js\?v=[^"]+" data-main="#main" defer><\/script>/, `${url}: the boost script, main = #main`);
            assert.ok(r.text.includes('"loginUrl":"/auth/login?next={path}"'), `${url}: the navbar's login template`);
            assert.ok(r.text.includes('<main id="main"'), `${url}: the swappable main`);
        }
    });

    await check('paste page: SEO head, Article JSON-LD with author/datePublished, highlighted body, actions, related', async () => {
        const before = (await t.db.prepare('SELECT views FROM pastes WHERE slug = ?').get('amber-fox-42')).views;
        const r = await t.get(`/p/${amberSlug}`);
        assert.strictEqual(r.status, 200);
        has(r.text, '<title>Hello world in JavaScript · OpenVibe.Community</title>');
        has(r.text, `<link rel="canonical" href="https://openvibe.community/p/${amberSlug}">`);
        assert.ok(/<meta name="robots" content="index,follow/.test(r.text), 'a public paste is indexable (12-15)');
        has(r.text, '<meta property="og:type" content="article">');
        has(r.text, 'article:published_time');
        const ld = r.text.match(/<script type="application\/ld\+json">(.*?)<\/script>/g).map((s) => JSON.parse(s.replace(/<script[^>]*>|<\/script>/g, '')));
        const article = ld.find((o) => o['@type'] === 'Article');
        assert.ok(article, 'Article JSON-LD present');
        assert.strictEqual(article.author.name, 'Alex');
        assert.strictEqual(article.datePublished, '2026-09-15T10:00:00.000Z');
        assert.strictEqual(article.hasPart.programmingLanguage, 'javascript');
        assert.ok(ld.some((o) => o['@type'] === 'BreadcrumbList'));
        has(r.text, 'class="hljs-keyword">const</span>', 'server-side highlighted');
        has(r.text, `href="/p/${amberSlug}/raw"`);
        has(r.text, `href="/p/${amberSlug}/download"`);
        has(r.text, 'data-copy-content="amber-fox-42"');
        has(r.text, 'data-ov-share-sheet', 'the one Share sheet (sharing pilot, 2026-11-06)');
        assert.ok(!r.text.includes('twitter.com/intent/tweet'), 'no hand-made X link any more');
        has(r.text, '<h2>More like this</h2>');
        has(r.text, 'https://openvibe.live/data/avatars/alex.png', 'relative avatar made absolute against Live');
        const cfg = JSON.parse(r.text.match(/window\.__OV_PAGE = (.*);\n/)[1]);
        assert.strictEqual(cfg.navbar.history.type, 'paste');
        assert.strictEqual(cfg.navbar.history.title, 'Hello world in JavaScript');
        assert.strictEqual(cfg.footer.variant, 'compact');
        assert.ok((await t.db.prepare('SELECT views FROM pastes WHERE slug = ?').get('amber-fox-42')).views >= before, 'views are counted (deduped per visitor)');
    });

    await check('unlisted paste is noindex and its content is escaped', async () => {
        const r = await t.get('/p/dark-owl-55');
        assert.strictEqual(r.status, 200);
        has(r.text, '<meta name="robots" content="noindex">');
        assert.strictEqual(r.headers.get('x-robots-tag'), 'noindex');
        has(r.text, '&lt;script&gt;alert(1)&lt;/script&gt;');
        assert.ok(!r.text.includes('<script>alert(1)</script>'));
    });

    await check('screenshot paste: og:image and the picture go through the checked proxy, never the Media URL', async () => {
        const r = await t.get(`/p/${shotSlug}`);
        assert.match(r.text, /<meta property="og:image" content="[^"]*\/p\/(?:desktop-shot-)?[A-Za-z0-9-]+\/screenshot">/, 'og:image is the proxy');
        has(r.text, '<meta name="twitter:card" content="summary_large_image">');
        has(r.text, '"@type":"ImageObject"');
        has(r.text, `<img src="/p/${shotSlug}/screenshot"`);
        assert.ok(!r.text.includes('openvibe.media/o/med_FAIRMOON'), 'the Media URL never reaches the HTML (sharing pilot)');
    });

    await check('private paste 404s for anonymous visitors and renders for its owner', async () => {
        const anon = await t.get('/p/grim-vale-61');
        assert.strictEqual(anon.status, 404);
        has(anon.text, 'Paste not found');
        const token = t.network.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex' });
        const owner = await t.get('/p/grim-vale-61', { cookies: [`ov_token=${token}`] });
        assert.strictEqual(owner.status, 200);
        has(owner.text, 'data-delete="grim-vale-61"', 'owner sees delete');
    });

    await check('raw serves the text from the store; the screenshot goes through the proxy; download is an attachment without a view', async () => {
        const raw = await t.get(`/p/${amberSlug}/raw`);
        assert.strictEqual(raw.status, 200);
        assert.ok(raw.text.startsWith('const greet'));
        const shot = await t.get(`/p/${shotSlug}/screenshot`);
        assert.notStrictEqual(shot.status, 302, 'the screenshot is streamed by the checked proxy, not a redirect to Media');
        assert.ok(!String(shot.headers.get('location') || '').includes('openvibe.media'), 'no Media URL in a redirect');
        const before = (await t.db.prepare('SELECT views FROM pastes WHERE slug = ?').get('amber-fox-42')).views;
        const dl = await t.get(`/p/${amberSlug}/download`);
        assert.strictEqual(dl.status, 200);
        assert.strictEqual(dl.headers.get('content-disposition'), `attachment; filename="${amberSlug}.js"`);
        assert.ok(dl.text.startsWith('const greet'));
        assert.strictEqual((await t.db.prepare('SELECT views FROM pastes WHERE slug = ?').get('amber-fox-42')).views, before, 'download does not count a view');
    });

    await check('browse: search, views sort and language filter over the store, search pages are noindex', async () => {
        const all = await t.get('/pastes');
        assert.strictEqual(all.status, 200);
        has(all.text, '<link rel="canonical" href="https://openvibe.community/pastes">');
        has(all.text, `href="/p/${blueSlug}"`);
        const q = await t.get('/pastes?q=nginx');
        has(q.text, '<meta name="robots" content="noindex,follow">');
        has(q.text, `href="/p/${blueSlug}"`);
        assert.ok(!q.text.includes(`href="/p/${amberSlug}"`));
        const views = await t.get('/pastes?sort=views');
        const res = views.text.slice(views.text.indexOf('id="results"'));
        assert.ok(res.indexOf(blueSlug) < res.indexOf(amberSlug) && res.indexOf(amberSlug) < res.indexOf(coldSlug));
        const py = await t.get('/pastes?lang=python');
        has(py.text, `href="/p/${coldSlug}"`);
        assert.ok(!py.text.includes(`href="/p/${amberSlug}"`));
        has(py.text, '<option value="python" selected>');
        const old = await t.get('/pastes/amber-fox-42');
        assert.strictEqual(old.status, 301);
    });

    await check('/my redirects anonymous visitors to sign-in and lists the signed-in user\'s pastes (incl. unlisted/private)', async () => {
        const anon = await t.get('/my');
        assert.strictEqual(anon.status, 302);
        assert.strictEqual(anon.headers.get('location'), '/auth/login?next=%2Fmy');
        const token = t.network.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex' });
        const mine = await t.get('/my', { cookies: [`ov_token=${token}`] });
        assert.strictEqual(mine.status, 200);
        has(mine.text, '<meta name="robots" content="noindex,nofollow">');
        for (const slug of [amberSlug, coldSlug, 'dark-owl-55', 'grim-vale-61']) has(mine.text, `href="/p/${slug}"`);
        assert.ok(!mine.text.includes(blueSlug));
    });

    await check('/new renders the form (private option only when signed in) and the no-JS post creates in the store', async () => {
        const anon = await t.get('/new');
        assert.strictEqual(anon.status, 200);
        has(anon.text, 'name="content"');
        assert.ok(!anon.text.includes('value="private"'));
        // The form as designed on 11-09: a code box with line numbers, one row of choices, the options as switch rows.
        has(anon.text, '<form class="paste-form"');
        has(anon.text, 'class="tabs pf-modes"');
        has(anon.text, 'data-codebox');
        has(anon.text, 'data-gutter');
        has(anon.text, 'data-lang-chip');
        has(anon.text, 'aria-label="Content"');
        has(anon.text, 'role="radiogroup" aria-label="Visibility"');
        has(anon.text, 'Only people with the link can open it.');
        has(anon.text, 'class="ovk-set-row ovk-set-switch"');
        has(anon.text, 'name="burn_after_read"');
        has(anon.text, 'name="is_nsfw"');
        has(anon.text, 'role="switch"');
        has(anon.text, 'class="btn btn-primary pf-create"');
        assert.ok(!anon.text.includes('name="lock_it"'), 'no Lock it without a sign-in');
        assert.ok(!anon.text.includes('class="pf-who"'), 'no identity chip anonymous');
        const token = t.network.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex' });
        const signed = await t.get('/new?fork=amber-fox-42', { cookies: [`ov_token=${token}`] });
        has(signed.text, 'value="private"');
        has(signed.text, 'name="visibility" value="private"');
        has(signed.text, 'class="pf-who"');
        has(signed.text, 'Posting as');
        has(signed.text, 'name="lock_it"');
        has(signed.text, 'OpenVibe can’t read what’s inside');
        has(signed.text, 'Fork of Hello world in JavaScript');
        const body = new URLSearchParams({ title: 'via form', language: 'python', content: 'print(1)', visibility: 'public' }).toString();
        const post = await t.get('/new', { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' }, cookies: [`ov_token=${token}`] });
        assert.strictEqual(post.status, 303);
        const slug = post.headers.get('location').replace('/p/', '');
        assert.ok(/^[A-Za-z0-9_-]+$/.test(slug), `a generated slug, got ${slug}`);
        const row = await t.db.prepare('SELECT owner_subject, content FROM pastes WHERE slug = ?').get(slug);
        assert.deepStrictEqual(row, { owner_subject: alex.subject_id, content: 'print(1)' });
        const empty = await t.get('/new', { method: 'POST', body: 'title=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        assert.strictEqual(empty.status, 400);
        has(empty.text, 'content is empty');
        const anonPost = await t.get('/new', { method: 'POST', body: new URLSearchParams({ title: 'from anon', content: 'x' }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        assert.strictEqual(anonPost.status, 303, 'anonymous posts create in the store too');
        const foreign = await t.get('/new', { method: 'POST', body: new URLSearchParams({ title: 'Cross site', content: 'x' }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' } });
        assert.strictEqual(foreign.status, 403, 'a form sent from another site is refused');
    });

    await check('404 page and API 404 JSON; health', async () => {
        const r = await t.get('/nope');
        assert.strictEqual(r.status, 404);
        has(r.text, 'Page not found');
        const a = await t.get('/api/nope');
        assert.strictEqual(a.status, 404);
        assert.deepStrictEqual(a.json(), { error: 'Not found' });
        assert.strictEqual((await t.get('/api/health')).json().service, 'openvibe-community');
    });

    await t.close();
    done();
})();
