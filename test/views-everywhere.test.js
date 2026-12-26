'use strict';
/**
 * Views on everything (the owner, 12-25: "add the views feature to everything else, like pastes and posts"): every
 * card of a paste, thread or post in every list (home, the paste browser, My pastes, a forum in both styles, search)
 * and each one's own page carries its one ref (data-ov-view="community:<kind>:<id>") and the place openvibe-shared's
 * ov-views.js fills with the eye and the number (data-ov-view-count). The number the server writes (data-ov-views) is
 * Media's, never Community's own counter. A private, unlisted, 18+ or burn-after-read paste, and a members-only or
 * adults-only thread, carry neither, and their page opens no view.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

/** The element that starts with the tag carrying this attribute, through its matching close tag. */
function elementWith(html, attr) {
    const at = html.indexOf(attr);
    if (at < 0) return null;
    const start = html.lastIndexOf('<', at);
    const tag = /^<([a-z]+)/.exec(html.slice(start))[1];
    const re = new RegExp(`<${tag}\\b|</${tag}>`, 'g');
    re.lastIndex = start;
    let depth = 0, m;
    while ((m = re.exec(html))) {
        depth += m[0].startsWith('</') ? -1 : 1;
        if (depth === 0) return html.slice(start, re.lastIndex);
    }
    return html.slice(start);
}
/** Every card for this ref carries the count place inside it; at least one card. */
function cardsCarryCount(html, ref, what) {
    const attr = `data-ov-view="${ref}"`;
    let rest = html, n = 0;
    while (rest.includes(attr)) {
        const el = elementWith(rest, attr);
        assert.ok(el.includes('data-ov-view-count'), `${what}: the card for ${ref} has a count place in it`);
        rest = rest.slice(rest.indexOf(attr) + attr.length);
        n++;
    }
    assert.ok(n > 0, `${what}: a card carries ${ref}`);
}
function saysNothing(html, id, what) {
    assert.ok(!html.includes(`:${id}"`), `${what}: no ref for ${id}`);
}

(async () => {
    const t = await boot({
        appOpts: {
            forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, votes: { perMinute: 1000 }, threadsPerDay: 1000 },
            searchQuery: { async search() { return { results: [
                { owner: 'community', type: 'paste', id: 'pub-note-11', title: 'Public note', canonical_url: 'https://openvibe.community/p/pub-note-11', facets: { kind: 'paste' } },
                { owner: 'community', type: 'paste', id: 'paste_9', title: 'Odd slug', canonical_url: 'https://openvibe.community/p/odd', facets: { kind: 'paste' } },
                // Indexed while public; its owner made it unlisted since, and Search has not removed it yet (sharing.js).
                { owner: 'community', type: 'paste', id: 'link-only-33', title: 'Was public', canonical_url: 'https://openvibe.community/p/was-public-Ab3dEf7h', facets: { kind: 'paste' } },
            ], next_cursor: null }; } },
        },
    });
    const alex = t.network.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const alexJwt = t.network.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const asAlex = { cookies: [`ov_token=${alexJwt}`] };
    const ins = t.db.prepare(`INSERT INTO pastes (slug, owner_subject, type, title, content, language, visibility, is_nsfw, burn_after_read, views, created_at, updated_at)
        VALUES (?, ?, 'paste', ?, ?, 'text', ?, ?, ?, ?, ?, ?)`);
    await ins.run('pub-note-11', alex.subject_id, 'Public note', 'public words', 'public', 0, 0, 5, '2026-12-25 10:00:00', '2026-12-25 10:00:00');
    await ins.run('pub-new-12', alex.subject_id, 'Not seen yet', 'new words', 'public', 0, 0, 4, '2026-12-25 09:00:00', '2026-12-25 09:00:00');
    await ins.run('link-only-33', alex.subject_id, 'Link only', 'unlisted words', 'unlisted', 0, 0, 1, '2026-12-25 11:00:00', '2026-12-25 11:00:00');
    await ins.run('just-me-44', alex.subject_id, 'Just me', 'private words', 'private', 0, 0, 1, '2026-12-25 12:00:00', '2026-12-25 12:00:00');
    await ins.run('adult-55', alex.subject_id, 'Adults', 'adult words', 'public', 1, 0, 3, '2026-12-25 13:00:00', '2026-12-25 13:00:00');
    await ins.run('burns-66', alex.subject_id, 'Burns', 'burn words', 'public', 0, 1, 0, '2026-12-25 14:00:00', '2026-12-25 14:00:00');
    const canon = (slug) => require('../server/pastes/store').canonicalForRef(t.db, slug);

    const forum = t.app.locals.forum;
    const who = { kind: 'user', subject: alex.subject_id, origin: 'user', staff: false };
    const board = (await forum.createThread(who, 'general', { title: 'Board talk', body: 'hello board' })).thread;
    const feed = (await forum.createThread(who, 'feedback', { title: 'Feed talk', body: 'hello feed' })).thread;
    const adult = (await forum.createThread(who, 'feedback', { title: 'Adult talk', body: 'grown ups', labels: ['18+'] })).thread;
    const gated = (await forum.createThread(who, 'general', { title: 'Members talk', body: 'members only' })).thread;
    await t.db.prepare('UPDATE threads SET members_only_owner = ? WHERE id = ?').run(alex.subject_id, gated.id);
    const firstPost = async (th) => (await t.db.prepare('SELECT id FROM posts WHERE thread_id = ? AND is_opening = 1').get(th.id)).id;
    const boardPost = await firstPost(board), adultPost = await firstPost(adult), gatedPost = await firstPost(gated);

    t.media.setViews({ 'community:paste:pub-note-11': 87, [`community:thread:${board.id}`]: 12, [`community:post:${boardPost}`]: 3 });

    await check('home: the paste card carries its ref, Media\'s number and the count place between who and when', async () => {
        const r = await t.get('/');
        assert.strictEqual(r.status, 200);
        cardsCarryCount(r.text, 'community:paste:pub-note-11', 'home');
        assert.ok(r.text.includes('data-ov-view="community:paste:pub-note-11" data-ov-views="87"'), 'Media\'s number, not Community\'s 5');
        const card = elementWith(r.text, 'data-ov-view="community:paste:pub-note-11"');
        assert.match(card, /<p class="ovk-card-meta"><span class="ovk-card-who">[\s\S]*?<\/span><span class="cm-view-count ov-view-count" data-ov-view-count aria-label="87 views"><svg class="ov-view-eye"[^>]*>[\s\S]*?<\/svg><span class="ov-view-num">87<\/span><\/span><time /, 'who, views (Media\'s 87, drawn in the page for a reader with JavaScript off), when');
        const unknown = elementWith(r.text, 'data-ov-view="community:paste:pub-new-12"');
        assert.ok(unknown.includes('<span class="cm-view-count" data-ov-view-count></span>'), 'no number known: the place stays empty for the client, never a 0');
        assert.ok(!/ovk-card-meta">(?:(?!<\/p>).)*\b5 views/.test(card), 'Community\'s own counter is not drawn');
        assert.ok(r.text.includes('data-ov-view="community:paste:pub-new-12"') && !r.text.includes('data-ov-view="community:paste:pub-new-12" data-ov-views'), 'no number known: none written (the client asks Media), never Community\'s 4');
        for (const s of ['link-only-33', 'just-me-44', 'adult-55', 'burns-66']) saysNothing(r.text, s, 'home');
    });

    await check('the paste browser and My pastes: public cards counted, private, unlisted, 18+ and burn cards say nothing', async () => {
        const r = await t.get('/pastes');
        cardsCarryCount(r.text, 'community:paste:pub-note-11', '/pastes');
        assert.match(elementWith(r.text, 'data-ov-view="community:paste:pub-note-11"'), /<span class="card-right">[\s\S]*?<span class="cm-view-count ov-view-count" data-ov-view-count aria-label="87 views"><svg [\s\S]*?<span class="ov-view-num">87<\/span><\/span><time /, '/pastes card: the number is in the page');
        assert.ok(!r.text.includes('title="Views"'), 'the old counter of its own is gone');
        const my = await t.get('/my', asAlex);
        assert.strictEqual(my.status, 200, my.text.slice(0, 200));
        cardsCarryCount(my.text, 'community:paste:pub-note-11', '/my');
        for (const s of ['link-only-33', 'just-me-44']) assert.ok(my.text.includes(`/p/${await canon(s)}`), `/my lists ${s}`);
        for (const s of ['link-only-33', 'just-me-44', 'adult-55', 'burns-66']) saysNothing(my.text, s, '/my');
        const cards = my.text.match(/<article class="card[\s\S]*?<\/article>/g) || [];
        const counted = cards.filter((c) => c.includes('data-ov-view-count'));
        assert.ok(cards.length >= 4 && counted.length === 2, `only the two public cards have a count place (${counted.length} of ${cards.length})`);
    });

    await check('a paste page: public opens its view and shows the number; private and unlisted open nothing and say nothing', async () => {
        const r = await t.get(`/p/${await canon('pub-note-11')}`);
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes(`<main id="main" class="page" data-ov-view-open="community:paste:pub-note-11" data-ov-view-site="community"`), 'the page says on <main> which paste it shows');
        cardsCarryCount(r.text, 'community:paste:pub-note-11', 'paste page');
        assert.match(r.text, /<p class="paste-meta">[\s\S]*?<time [\s\S]*?<span class="cm-views"><span class="sep">·<\/span><span class="cm-view-count ov-view-count" data-ov-view-count aria-label="87 views"><svg class="ov-view-eye"[^>]*>[\s\S]*?<\/svg><span class="ov-view-num">87<\/span><\/span><\/span>/, 'after the time, in the meta line, with Media\'s 87 in the page');
        for (const [slug, opts] of [['just-me-44', asAlex], ['link-only-33', {}], ['link-only-33', asAlex]]) {
            const p = await t.get(`/p/${await canon(slug)}`, opts);
            assert.strictEqual(p.status, 200, slug);
            assert.ok(!p.text.includes('data-ov-view-open') && !p.text.includes('ov-open-view'), `${slug}: no view opened`);
            const own = elementWith(p.text, 'class="paste" itemscope');
            assert.ok(own && own.includes('class="paste-meta"'), `${slug}: the paste itself`);
            assert.ok(!own.includes('data-ov-view'), `${slug}: no ref and no count place on the paste (its related public pastes have their own)`);
            saysNothing(p.text, slug, slug);
        }
    });

    await check('a forum in both styles: the public thread row has its ref and count; members-only and 18+ rows neither', async () => {
        const b = await t.get('/forum/general', asAlex);
        assert.strictEqual(b.status, 200);
        cardsCarryCount(b.text, `community:thread:${board.id}`, 'board');
        assert.ok(b.text.includes(`data-ov-view="community:thread:${board.id}" data-ov-views="12"`));
        assert.ok(b.text.includes('Members talk'), 'the gated topic is listed');
        assert.ok(!b.text.includes(`community:thread:${gated.id}"`), 'members-only: no ref');
        assert.strictEqual((elementWith(b.text, 'Members talk</a>') || '').includes('data-ov-view-count'), false);
        const gatedRow = b.text.slice(b.text.lastIndexOf('<tr', b.text.indexOf('Members talk')), b.text.indexOf('</tr>', b.text.indexOf('Members talk')));
        assert.ok(!gatedRow.includes('data-ov-view'), 'members-only row: no ref, no count place');
        const f = await t.get('/forum/feedback');
        cardsCarryCount(f.text, `community:thread:${feed.id}`, 'feed forum');
        assert.ok(f.text.includes('Adult talk'));
        const adultRow = f.text.slice(f.text.lastIndexOf('<li', f.text.indexOf('Adult talk')), f.text.indexOf('</li>', f.text.indexOf('Adult talk')));
        assert.ok(!adultRow.includes('data-ov-view'), '18+ row: no ref, no count place');
    });

    await check('a thread page in both styles: opened, its number by the time, each post a card with its count', async () => {
        const b = await t.get(`/forum/general/${board.slug}`);
        assert.strictEqual(b.status, 200);
        assert.ok(b.text.includes(`<main id="main" class="page" data-ov-view-open="community:thread:${board.id}" data-ov-view-site="community"`), 'board style: <main> names the thread');
        assert.ok(b.text.includes(`data-ov-view-count="community:thread:${board.id}" data-ov-views="12" aria-label="12 views"><svg class="ov-view-eye"`), 'the page head names its thread and Media\'s number');
        assert.match(elementWith(b.text, `data-ov-view-count="community:thread:${board.id}"`), /<span class="ov-view-num">12<\/span><\/span>$/, 'and draws the 12 itself');
        assert.match(elementWith(b.text, `data-ov-view="community:post:${boardPost}"`), /<span class="ov-view-num">3<\/span>/, 'a post\'s known number is in the page');
        cardsCarryCount(b.text, `community:post:${boardPost}`, 'board post');
        assert.ok(b.text.includes(`data-ov-view="community:post:${boardPost}" data-ov-views="3"`));
        const f = await t.get(`/forum/feedback/${feed.slug}`);
        assert.ok(f.text.includes(`<main id="main" class="page" data-ov-view-open="community:thread:${feed.id}" data-ov-view-site="community"`), 'feed style: <main> names the thread');
        assert.match(f.text, new RegExp(`<p class="paste-meta">[\\s\\S]*?<time [^>]*>[^<]*</time> <span class="cm-views"><span class="sep">·</span><span class="cm-view-count" data-ov-view-count="community:thread:${feed.id}"></span></span>`), 'with the author and the time');
        const feedPost = await firstPost(feed);
        cardsCarryCount(f.text, `community:post:${feedPost}`, 'feed post');
    });

    await check('a members-only or 18+ thread page opens no view and says nothing, for its own author too', async () => {
        for (const [path, th, post] of [[`/forum/feedback/${adult.slug}`, adult, adultPost], [`/forum/general/${gated.slug}`, gated, gatedPost]]) {
            const r = await t.get(path, asAlex);
            assert.strictEqual(r.status, 200, `${path}: ${r.text.slice(0, 120)}`);
            assert.ok(r.text.includes(th.title), path);
            assert.ok(!r.text.includes('data-ov-view-open') && !r.text.includes('ov-open-view'), `${path}: no view opened`);
            assert.ok(!r.text.includes('data-ov-view'), `${path}: no ref and no count place`);
            saysNothing(r.text, post, path);
        }
    });

    await check('search: a paste hit carries its ref and count place; a hit whose slug is not known has neither', async () => {
        const r = await t.get('/search?q=note');
        assert.strictEqual(r.status, 200);
        cardsCarryCount(r.text, 'community:paste:pub-note-11', 'search');
        const odd = elementWith(r.text, 'Odd slug');
        assert.ok(!r.text.includes('paste_9"'), 'no ref for paste_9');
        assert.ok(odd !== null);
        assert.ok(r.text.includes('Was public'), 'the late hit is still listed by Search');
        assert.ok(!r.text.includes('link-only-33'), 'a hit for a paste that is no longer public never puts its slug (its key) in the page');
        await t.db.prepare("UPDATE pastes SET visibility = 'unlisted' WHERE slug = ?").run('pub-note-11');
        const late = await t.get('/search?q=note');
        assert.ok(late.text.includes('Public note'), 'Search still lists it');
        saysNothing(late.text, 'pub-note-11', 'checked as the paste is now: just made unlisted, no ref');
        assert.ok(!late.text.includes('data-ov-view-count'), 'and no count place');
        await t.db.prepare("UPDATE pastes SET visibility = 'public' WHERE slug = ?").run('pub-note-11');
    });

    await check('"More like this": a public related card shows Media\'s number with JavaScript off, set on copies of the cached rows', async () => {
        const r = await t.get(`/p/${await canon('pub-new-12')}`);
        assert.strictEqual(r.status, 200);
        const section = elementWith(r.text, 'id="related"');
        assert.ok(section, 'the page lists related pastes');
        const card = elementWith(section, 'data-ov-view="community:paste:pub-note-11"');
        assert.ok(card, 'the public related paste is a counted card');
        assert.ok(card.includes('data-ov-view="community:paste:pub-note-11" data-ov-views="87"'), 'Media\'s number on the card');
        assert.match(card, /<span class="cm-view-count ov-view-count" data-ov-view-count aria-label="87 views"><svg class="ov-view-eye"[^>]*>[\s\S]*?<\/svg><span class="ov-view-num">87<\/span><\/span>/, 'and drawn in the page, not an empty place');
        for (const s of ['link-only-33', 'just-me-44', 'adult-55', 'burns-66']) saysNothing(section, s, 'related');
        const cached = await require('../server/pastes/catalog').related({ slug: 'pub-new-12', type: 'paste', language: 'text' }, 6);
        assert.ok(cached.some((p) => p.slug === 'pub-note-11'), 'the same cached rows');
        assert.ok(cached.every((p) => p.media_views === undefined && p.views_real === undefined), 'the cached rows themselves are not decorated');
    });

    await check('a public paste attached to or linked from a public post: its card has its ref and Media\'s number in both layouts', async () => {
        const attached = (await forum.createThread(who, 'general', { title: 'Board pastes', body: 'see these', pastes: ['pub-note-11', 'link-only-33', 'adult-55'] })).thread;
        const linked = (await forum.createThread(who, 'feedback', { title: 'Feed paste', body: 'see [the note](/p/pub-note-11)' })).thread;
        const hidden = (await forum.createThread(who, 'general', { title: 'Members pastes', body: 'for members', pastes: ['pub-note-11'] })).thread;
        await t.db.prepare('UPDATE threads SET members_only_owner = ? WHERE id = ?').run(alex.subject_id, hidden.id);
        for (const [path, layout] of [[`/forum/general/${attached.slug}`, 'board'], [`/forum/feedback/${linked.slug}`, 'feed']]) {
            const r = await t.get(path);
            assert.strictEqual(r.status, 200, path);
            const fig = elementWith(r.text, 'class="paste-embed" data-ov-view="community:paste:pub-note-11"');
            assert.ok(fig, `${layout}: the paste card carries its ref`);
            assert.ok(fig.includes('data-ov-views="87"'), `${layout}: Media's number on the card`);
            assert.match(fig, /<figcaption>[\s\S]*?<span class="cm-views"> · <span class="cm-view-count ov-view-count" data-ov-view-count aria-label="87 views"><svg [\s\S]*?<span class="ov-view-num">87<\/span><\/span><\/span><\/span><\/figcaption>/, `${layout}: the number is in the caption, without JavaScript`);
        }
        const b = await t.get(`/forum/general/${attached.slug}`);
        assert.strictEqual((b.text.match(/<figure class="paste-embed"/g) || []).length, 3, 'all three attached pastes are shown');
        for (const s of ['link-only-33', 'adult-55']) saysNothing(b.text, s, 'an unlisted or 18+ attached paste');
        const m = await t.get(`/forum/general/${hidden.slug}`, asAlex);
        assert.strictEqual(m.status, 200);
        assert.ok(m.text.includes('class="paste-embed"'), 'the members-only thread shows its paste');
        assert.ok(!m.text.includes('data-ov-view'), 'members-only: the public paste in it is not counted either');
    });

    await check('an owner\'s real numbers on a cached catalog row never reach the next anonymous reader', async () => {
        t.media.setViews({}, { 'community:paste:pub-note-11': { people: 61, watched: 40, by_site: [] } });
        for (const path of ['/pastes?sort=views', '/']) {
            const own = await t.get(path, asAlex);
            assert.strictEqual(own.status, 200, path);
            assert.ok(own.text.includes('data-ov-views-real='), `${path}: the owner sees their real numbers`);
            const anon = await t.get(path);
            assert.strictEqual(anon.status, 200, path);
            assert.ok(anon.text.includes('data-ov-view="community:paste:pub-note-11"'), `${path}: the same card`);
            assert.ok(!anon.text.includes('data-ov-views-real') && !anon.text.includes('&quot;people&quot;:61'), `${path}: no real numbers for an anonymous reader`);
        }
        const related = await t.get(`/p/${await canon('pub-new-12')}`);
        assert.ok(!related.text.includes('data-ov-views-real'), 'nor on a related card that came from the same rows');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
