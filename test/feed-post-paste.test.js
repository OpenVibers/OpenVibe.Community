'use strict';
/**
 * A post with pictures also makes one paste (plan §AB.36, the owner: "when you put images in the feed, it
 * should go to paste automatically, which also makes a community forum post … interconnected"):
 *   - one paste per post (the pictures, the post's words, the poster as its owner, public as the post is),
 *     and the paste opens the post's own forum thread, so the post, the paste and the thread are one thing;
 *   - the post's feed item carries the paste's address and the thread's;
 *   - one place to reply: a comment on the post and a comment on the paste are the same comment;
 *   - a post without pictures makes no paste, and the same post again makes nothing new.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
// The module under test: the feed composer's route (POST /api/v1/posts).
const postsApi = require('../server/forum/api');

(async () => {
    const t = await boot({
        authority: 'community',
        pasteLimits: { cooldownSeconds: 0 },
        appOpts: {
            forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 } },
            commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } },
        },
    });
    const net = t.network;
    const poster = net.addUser({ network_user_id: 61, username: 'poster', display_name: 'Poster' });
    const reader = net.addUser({ network_user_id: 62, username: 'reader', display_name: 'Reader' });
    const posterJwt = net.sign({ id: 61, subject_id: poster.subject_id, username: 'poster', display_name: 'Poster', role: 'user' });
    const readerJwt = net.sign({ id: 62, subject_id: reader.subject_id, username: 'reader', display_name: 'Reader', role: 'user' });

    const call = (path, { method = 'GET', token, json } = {}) => {
        const h = {};
        if (token) h.authorization = `Bearer ${token}`;
        let body;
        if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
        return t.get(path, { method, headers: h, body });
    };
    const post = (json, token = posterJwt) => call('/api/v1/posts', { method: 'POST', token, json });
    const count = async (sql, ...args) => Number((await t.db.prepare(sql).get(...args)).c);

    /** One picture the person uploaded: the forum's own upload leaves this row behind. */
    const picture = async (name, owner = poster.subject_id) => {
        const mediaId = ids.newId('media');
        await t.db.prepare('INSERT INTO attachments (media_id, owner_subject, filename, mime, size_bytes, url) VALUES (?, ?, ?, ?, ?, ?)')
            .run(mediaId, owner, name, 'image/png', 12, `https://openvibe.media/o/${mediaId}`);
        return mediaId;
    };

    let made;
    let threadSlug;

    await check('the feed composer answers with the paste its post made', async () => {
        const limit = () => (req, res, next) => next();
        limit.reads = limit;
        const router = postsApi.createPostsApi({ forum: {}, pulse: null, viewers: { middleware: () => (req, res, next) => next() }, limits: limit, db: null });
        const paths = router.stack.map((layer) => layer.route && layer.route.path).filter(Boolean);
        assert.ok(paths.includes('/'), 'the posts route is here: ' + paths.join(', '));
    });

    await check('a post with two pictures makes one paste, owned by the poster, public as the post is', async () => {
        const one = await picture('one.png');
        const two = await picture('two.png');
        const r = await post({ text: 'Two pictures from the feed', pictures: [{ media_id: one, alt: 'The first picture' }, { media_id: two, alt: 'The second picture' }] });
        assert.strictEqual(r.status, 201, r.text);
        made = r.json();
        threadSlug = made.url.split('/').pop();
        assert.ok(made.paste && made.paste.slug, 'the post answers with its paste');
        assert.match(made.paste.url, /\/p\/[A-Za-z0-9_-]+$/);
        assert.match(made.paste.thread_url, /\/forum\/status\//);

        const rows = await t.db.prepare('SELECT p.* FROM pastes p JOIN post_pastes pp ON pp.paste_id = p.id WHERE pp.post_id = ?').all(made.post_id);
        assert.strictEqual(rows.length, 1, 'one paste per post');
        const paste = rows[0];
        assert.strictEqual(paste.owner_subject, poster.subject_id, 'the poster owns it');
        assert.strictEqual(paste.visibility, 'public', 'public as the post is');
        assert.strictEqual(paste.type, 'screenshot');
        assert.strictEqual(paste.content, 'Two pictures from the feed', 'the post\'s words are its text');
        assert.strictEqual(paste.screenshot_url, `https://openvibe.media/o/${one}`, 'the first picture is its picture');
        const meta = JSON.parse(paste.metadata);
        assert.strictEqual(meta.pictures.length, 2, 'both pictures');
        assert.deepStrictEqual(meta.pictures.map((p) => p.alt), ['The first picture', 'The second picture']);
        assert.strictEqual(meta.source_post.id, Number(made.post_id), 'the paste knows the post it came from');
        assert.ok(meta.source_post.url.includes(`/forum/status/${threadSlug}`), 'and the thread it is in');
    });

    await check('the paste opens the post\'s own thread: one conversation for the three', async () => {
        const paste = await t.db.prepare('SELECT p.* FROM pastes p JOIN post_pastes pp ON pp.paste_id = p.id WHERE pp.post_id = ?').get(made.post_id);
        const ct = await t.db.prepare("SELECT * FROM comment_threads WHERE ref_service = 'community' AND ref_type = 'paste' AND ref_id = ?").get(paste.slug);
        assert.ok(ct, 'the paste has a comment thread');
        assert.strictEqual(Number(ct.forum_thread_id), Number(made.id), 'the thread it opens is the post\'s own');
        const threads = await count('SELECT COUNT(*) AS c FROM comment_threads WHERE forum_thread_id = ?', made.id);
        assert.strictEqual(threads, 1, 'one thread, not two');
    });

    await check('the post shows the paste, and the paste page links back to the post', async () => {
        const thread = await call(`/api/v1/spaces/status/threads/${threadSlug}`);
        assert.strictEqual(thread.status, 200, thread.text);
        const opening = thread.json().posts[0];
        assert.ok(opening.pastes && opening.pastes.length === 1, 'the post carries its paste');
        assert.strictEqual(opening.pastes[0].slug, made.paste.slug);
        const page = await t.get(made.paste.url.replace('https://openvibe.community', ''));
        assert.strictEqual(page.status, 200, page.text);
        assert.ok(page.text.includes('Posted in the forum'), 'the paste page links back to the forum');
        assert.ok(page.text.includes(`/forum/status/${threadSlug}`), 'to the thread the post is in');
    });

    await check('the post\'s feed item carries the paste\'s address and the thread\'s', async () => {
        const activity = await t.get('/api/v1/activity?limit=100');
        assert.strictEqual(activity.status, 200, activity.text);
        const items = activity.json().items;
        const item = items.find((i) => i.type === 'paste' && i.id === made.paste.slug);
        assert.ok(item, 'the post is in the feed as its paste');
        assert.strictEqual(item.kind, 'pic');
        assert.strictEqual(item.url, `https://openvibe.community/p/${made.paste.slug}`, 'the paste\'s address');
        assert.strictEqual(item.forum_url, `https://openvibe.community/forum/status/${threadSlug}`, 'the thread\'s address');
        assert.ok(item.picture_url && item.picture_url.includes('med_'), 'the card shows the picture');
        const forThisPost = items.filter((i) => i.id === made.paste.slug || i.id === String(made.id));
        assert.strictEqual(forThisPost.length, 1, 'one item for the post, not two');
    });

    await check('one place to reply: the post and the paste are the same thread', async () => {
        const byPaste = await call('/api/v1/comments/threads/resolve', { method: 'POST', token: readerJwt, json: { ref: { service: 'community', type: 'paste', id: made.paste.slug } } });
        assert.strictEqual(byPaste.status, 200, byPaste.text);
        const byPost = await call('/api/v1/comments/threads/resolve', { method: 'POST', token: readerJwt, json: { ref: { service: 'community', type: 'post', id: String(made.post_id) } } });
        assert.strictEqual(byPost.status, 200, byPost.text);
        assert.strictEqual(byPost.json().thread.access_id, byPaste.json().thread.access_id, 'the same thread');
        assert.strictEqual(byPaste.json().thread.forum_url, `/forum/status/${threadSlug}`, 'and the thread the post is in');
        // A comment on the paste is a reply in the post's thread.
        const comment = await call(`/api/v1/comments/threads/${byPaste.json().thread.access_id}/comments`, { method: 'POST', token: readerJwt, json: { message: 'Nice pictures' } });
        assert.strictEqual(comment.status, 201, comment.text);
        const thread = await call(`/api/v1/spaces/status/threads/${threadSlug}`);
        assert.ok(thread.json().posts.some((p) => p.body_markdown === 'Nice pictures'), 'the comment is in the thread');
        assert.strictEqual(thread.json().thread.reply_count, 1);
        // A reply in the forum is a comment on the paste.
        const reply = await call(`/api/v1/spaces/status/threads/${threadSlug}/posts`, { method: 'POST', token: readerJwt, json: { body: 'A reply in the forum' } });
        assert.strictEqual(reply.status, 201, reply.text);
        const comments = await call(`/api/v1/comments/threads/${byPaste.json().thread.access_id}`);
        assert.strictEqual(comments.status, 200, comments.text);
        assert.strictEqual(comments.json().thread.comment_count, 2, 'both are on the one thread');
        const messages = comments.json().comments.map((c) => c.message);
        assert.ok(messages.includes('Nice pictures') && messages.includes('A reply in the forum'));
    });

    await check('the same post again makes nothing new', async () => {
        const before = await count('SELECT COUNT(*) AS c FROM pastes');
        const thread = await t.db.prepare('SELECT * FROM threads WHERE id = ?').get(made.id);
        const postRow = await t.db.prepare('SELECT * FROM posts WHERE id = ?').get(made.post_id);
        const again = await t.app.locals.forum.ensurePostPaste(
            { kind: 'user', subject: poster.subject_id, staff: false, origin: 'user' },
            { thread, post: postRow, spaceSlug: 'status' },
        );
        assert.ok(again, 'the paste is still there');
        assert.strictEqual(again.created, false, 'nothing new was made');
        assert.strictEqual(again.paste.slug, made.paste.slug);
        assert.strictEqual(await count('SELECT COUNT(*) AS c FROM pastes'), before, 'no second paste');
        assert.strictEqual(await count('SELECT COUNT(*) AS c FROM post_pastes WHERE post_id = ?', made.post_id), 1, 'one link');
        assert.strictEqual(await count('SELECT COUNT(*) AS c FROM comment_threads WHERE ref_type = \'paste\' AND ref_id = ?', made.paste.slug), 1, 'one thread');
    });

    await check('a post without pictures makes no paste', async () => {
        const before = await count('SELECT COUNT(*) AS c FROM pastes');
        const r = await post({ text: 'Words only' });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json().paste, null, 'no paste');
        assert.strictEqual(await count('SELECT COUNT(*) AS c FROM pastes'), before, 'no new paste');
        const links = await count('SELECT COUNT(*) AS c FROM post_pastes WHERE post_id = ?', r.json().post_id);
        assert.strictEqual(links, 0);
    });

    await check('a description AI wrote is said to be AI\'s; the poster\'s own is not marked (plan 115)', async () => {
        const guessed = await picture('guessed.png');
        const written = await picture('written.png');
        const r = await post({ text: 'Described two ways', pictures: [
            { media_id: guessed, alt: 'A dog on a beach', alt_source: 'ai' },
            { media_id: written, alt: 'My cat asleep', alt_source: 'person' },
        ] });
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual(r.json().pictures.map((p) => p.alt_source), ['ai', 'person'], 'the answer says who wrote each');
        const row = await t.db.prepare('SELECT alt, alt_source FROM attachments WHERE media_id = ?').get(guessed);
        assert.deepStrictEqual({ ...row }, { alt: 'A dog on a beach', alt_source: 'ai' }, 'kept with the picture');
        const slug = r.json().url.split('/').pop();
        const api = await call(`/api/v1/spaces/status/threads/${slug}`);
        assert.deepStrictEqual(api.json().posts[0].attachments.map((a) => a.alt_source), ['ai', 'person']);
        const page = await t.get(`/forum/status/${slug}`);
        assert.strictEqual(page.status, 200, page.text);
        assert.ok(page.text.includes('alt="AI description: A dog on a beach"'), 'a screen reader hears it is AI\'s');
        assert.ok(page.text.includes('alt="My cat asleep"'), 'the poster\'s own words stay as written');
        assert.match(page.text, /class="post-images-ai[^"]*"><span class="badge badge-ai"[^>]*>AI<\/span> Picture description by AI\. It can be wrong\./, 'and a reader sees it');
    });

    await check('alt_source is ai or person; no description, no source', async () => {
        const bad = await post({ text: 'Odd source', pictures: [{ media_id: await picture('odd.png'), alt: 'Something', alt_source: 'robot' }] });
        assert.strictEqual(bad.status, 400, bad.text);
        assert.strictEqual(bad.json().code, 'post.invalid_pictures');
        const bare = await picture('bare.png');
        const r = await post({ text: 'No description', pictures: [{ media_id: bare, alt_source: 'ai' }] });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json().pictures[0].alt_source, null, 'nothing to mark');
        const page = await t.get(`/forum/status/${r.json().url.split('/').pop()}`);
        assert.ok(!page.text.includes('post-images-ai'), 'no AI line without an AI description');
    });

    await check('a thread or a reply refuses an alt_source it does not know, as POST /api/v1/posts does (plan 115)', async () => {
        // The forum's own routes take pictures too (preparePictures). 'AI' read as "not said" showed an AI description
        // as the poster's own words: alt="A dog" with no mark, where /api/v1/posts answered 400.
        const writer = net.addUser({ network_user_id: 66, username: 'forumwriter', display_name: 'Forum Writer' });
        const jwt = net.sign({ id: 66, subject_id: writer.subject_id, username: 'forumwriter', display_name: 'Forum Writer', role: 'user' });
        const pic = (name) => picture(name, writer.subject_id);
        const row = async (mediaId) => ({ ...(await t.db.prepare('SELECT alt, alt_source, post_id FROM attachments WHERE media_id = ?').get(mediaId)) });
        const odd = await pic('odd-thread.png');
        const thread = await call('/api/v1/spaces/general/threads', { method: 'POST', token: jwt, json: { title: 'A dog I saw', body: 'Look',
            pictures: [{ media_id: odd, alt: 'A dog', alt_source: 'AI' }] } });
        assert.strictEqual(thread.status, 400, thread.text);
        assert.strictEqual(thread.json().code, 'pictures.invalid');
        assert.deepStrictEqual(await row(odd), { alt: null, alt_source: null, post_id: null }, 'nothing posted, nothing kept');
        // Refused before any picture is touched: a good first picture is not rewritten by a request its second spoils.
        const good = await pic('good-thread.png');
        const mixed = await call('/api/v1/spaces/general/threads', { method: 'POST', token: jwt, json: { title: 'Two dogs', body: 'Look',
            pictures: [{ media_id: good, alt: 'My dog', alt_source: 'person' }, { media_id: odd, alt: 'A dog', alt_source: 'auto' }] } });
        assert.strictEqual(mixed.status, 400, mixed.text);
        assert.deepStrictEqual(await row(good), { alt: null, alt_source: null, post_id: null });
        // The known values still pass on the thread route, and a reply is held to the same rule.
        const made = await call('/api/v1/spaces/general/threads', { method: 'POST', token: jwt, json: { title: 'A dog I saw', body: 'Look',
            pictures: [{ media_id: odd, alt: 'A dog', alt_source: 'ai' }] } });
        assert.strictEqual(made.status, 201, made.text);
        assert.strictEqual(made.json().post.attachments[0].alt_source, 'ai');
        const replyPic = await pic('odd-reply.png');
        const reply = await call(`/api/v1/spaces/general/threads/${made.json().thread.slug}/posts`, { method: 'POST', token: jwt, json: { body: 'And another',
            pictures: [{ media_id: replyPic, alt: 'A cat', alt_source: 'Ai' }] } });
        assert.strictEqual(reply.status, 400, reply.text);
        assert.strictEqual(reply.json().code, 'pictures.invalid');
        assert.deepStrictEqual(await row(replyPic), { alt: null, alt_source: null, post_id: null });
    });

    await check('a picture-only post is not named by an AI description; its paste page still marks AI descriptions (plan 115)', async () => {
        // Its own poster: the route allows six posts a minute each, and these are five.
        const describer = net.addUser({ network_user_id: 63, username: 'describer', display_name: 'Describer' });
        const jwt = net.sign({ id: 63, subject_id: describer.subject_id, username: 'describer', display_name: 'Describer', role: 'user' });
        const send = (json) => post(json, jwt);
        const pic = (name) => picture(name, describer.subject_id);
        const titles = async (r) => {
            assert.strictEqual(r.status, 201, r.text);
            const thread = await t.db.prepare('SELECT title FROM threads WHERE id = ?').get(r.json().id);
            const paste = await t.db.prepare('SELECT p.title FROM pastes p JOIN post_pastes pp ON pp.paste_id = p.id WHERE pp.post_id = ?').get(r.json().post_id);
            return { thread: thread.title, paste: paste.title };
        };
        const ai = await send({ text: '', pictures: [
            { media_id: await pic('ai-first.png'), alt: 'A dog on a beach at dusk', alt_source: 'ai' },
            { media_id: await pic('ai-second.png'), alt: 'A red kite in the sky', alt_source: 'ai' },
        ] });
        const aiTitles = await titles(ai);
        assert.match(aiTitles.thread, /^Status: Shared a picture · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, 'an AI description names neither the thread');
        assert.strictEqual(aiTitles.paste, 'A picture', 'nor the paste');
        const page = await t.get(ai.json().paste.url.replace('https://openvibe.community', ''));
        assert.strictEqual(page.status, 200, page.text);
        assert.ok(page.text.includes('alt="AI description: A dog on a beach at dusk"'), 'the paste\'s first picture is marked AI\'s');
        assert.ok(page.text.includes('alt="AI description: A red kite in the sky"'), 'and its next picture too');
        assert.ok(!/alt="A (dog on a beach at dusk|red kite in the sky)"/.test(page.text), 'never unmarked');
        assert.match(page.text, /class="post-images-ai[^"]*"><span class="badge badge-ai"[^>]*>AI<\/span> Picture descriptions by AI\. They can be wrong\./, 'and a reader sees it on the paste page');
        // The controls: a person's description, one that does not say who wrote it (every row before 0048) and none.
        assert.deepStrictEqual(await titles(await send({ text: '', pictures: [{ media_id: await pic('own.png'), alt: 'My cat asleep on the sofa', alt_source: 'person' }] })),
            { thread: 'Status: My cat asleep on the sofa', paste: 'My cat asleep on the sofa' }, 'a person\'s words as written');
        assert.deepStrictEqual(await titles(await send({ text: '', pictures: [{ media_id: await pic('legacy.png'), alt: 'An old bridge in fog' }] })),
            { thread: 'Status: An old bridge in fog', paste: 'An old bridge in fog' }, 'an unsaid source as written');
        const blank = await titles(await send({ text: '', pictures: [{ media_id: await pic('blank.png'), alt_source: 'ai' }] }));
        assert.match(blank.thread, /^Status: Shared a picture · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, 'no description, the neutral name');
        assert.strictEqual(blank.paste, 'A picture');
        const worded = await titles(await send({ text: 'Words of my own', pictures: [{ media_id: await pic('worded.png'), alt: 'A guess', alt_source: 'ai' }] }));
        assert.deepStrictEqual(worded, { thread: 'Status: Words of my own', paste: 'Words of my own' }, 'the post\'s words win over any description');
    });

    await check('two picture-only posts in a row, each described by AI, are two posts, not "a duplicate" (plan 115)', async () => {
        // An AI description no longer names the thread, so both get the neutral "Shared a picture · <minute>" name; the
        // repeat check must still tell two different pictures apart, as it did when the description named them.
        const sharer = net.addUser({ network_user_id: 65, username: 'sharer', display_name: 'Sharer' });
        const jwt = net.sign({ id: 65, subject_id: sharer.subject_id, username: 'sharer', display_name: 'Sharer', role: 'user' });
        const pic = (name) => picture(name, sharer.subject_id);
        const first = await post({ text: '', pictures: [{ media_id: await pic('sunrise.png'), alt: 'A sunrise over hills', alt_source: 'ai' }] }, jwt);
        assert.strictEqual(first.status, 201, first.text);
        const second = await post({ text: '', pictures: [{ media_id: await pic('harbour.png'), alt: 'Boats in a harbour', alt_source: 'ai' }] }, jwt);
        assert.strictEqual(second.status, 201, second.text);
        assert.notStrictEqual(second.json().id, first.json().id, 'its own thread');
        // Neither described at all: the same neutral name, and still two posts.
        const third = await post({ text: '', pictures: [{ media_id: await pic('bare-one.png') }] }, jwt);
        assert.strictEqual(third.status, 201, third.text);
        // The same words twice is still a repeat: only the pictures tell posts with one name apart.
        const words = await post({ text: 'Same words twice' }, jwt);
        assert.strictEqual(words.status, 201, words.text);
        const again = await post({ text: 'Same words twice' }, jwt);
        assert.strictEqual(again.status, 400, again.text);
        assert.strictEqual(again.json().code, 'request.duplicate');
    });

    await check('independent-image-alt: every picture on a post\'s paste is read by its own description, never by the title (plan 115)', async () => {
        // Its own poster, for the route's six posts a minute.
        const author = net.addUser({ network_user_id: 64, username: 'altauthor', display_name: 'Alt Author' });
        const jwt = net.sign({ id: 64, subject_id: author.subject_id, username: 'altauthor', display_name: 'Alt Author', role: 'user' });
        const pic = (name) => picture(name, author.subject_id);
        const pastePage = async (json) => {
            const r = await post(json, jwt);
            assert.strictEqual(r.status, 201, r.text);
            const page = await t.get(r.json().paste.url.replace('https://openvibe.community', ''));
            assert.strictEqual(page.status, 200, page.text);
            return [...page.text.matchAll(/<figure class="shot[^"]*">\s*<a [^>]*><img [^>]*alt="([^"]*)"/g)].map((m) => m[1]);
        };
        // A picture-only paste: AI described the first picture and nobody the second. The paste is named neutrally,
        // and the second picture must not borrow the first one's words.
        assert.deepStrictEqual(await pastePage({ text: '', pictures: [
            { media_id: await pic('lighthouse.png'), alt: 'A lighthouse on a cliff', alt_source: 'ai' },
            { media_id: await pic('undescribed.png') },
        ] }), ['AI description: A lighthouse on a cliff', 'Picture 2 of 2, no description']);
        // The post's own words name the paste; each picture still says what it shows, and who wrote that.
        assert.deepStrictEqual(await pastePage({ text: 'Our trip to the coast', pictures: [
            { media_id: await pic('sand.png'), alt: 'Waves on black sand', alt_source: 'person' },
            { media_id: await pic('gull.png'), alt: 'A gull on a post', alt_source: 'ai' },
            { media_id: await pic('pier.png'), alt: 'An old pier' },
        ] }), ['Waves on black sand', 'AI description: A gull on a post', 'An old pier']);
        // An AI description of the first picture keeps its mark under a title of the poster's own.
        assert.deepStrictEqual(await pastePage({ text: 'Look at this', pictures: [{ media_id: await pic('guess.png'), alt: 'A guess', alt_source: 'ai' }] }),
            ['AI description: A guess']);
        // No description: a neutral name, not the post's words.
        assert.deepStrictEqual(await pastePage({ text: 'Words, not a description', pictures: [{ media_id: await pic('plain.png') }] }),
            ['Picture, no description']);
    });

    await check('a picture the person takes back does not stay in the feed as a paste', async () => {
        const three = await picture('three.png');
        const r = await post({ text: 'A picture to take back', pictures: [{ media_id: three, alt: 'Take this back' }] });
        assert.strictEqual(r.status, 201, r.text);
        const pasteSlug = r.json().paste.slug;
        const gone = await call(`/api/v1/posts/${r.json().post_id}`, { method: 'DELETE', token: posterJwt });
        assert.strictEqual(gone.status, 200, gone.text);
        const row = await t.db.prepare('SELECT deleted_at, visibility FROM pastes WHERE slug = ?').get(pasteSlug);
        assert.ok(row.deleted_at, 'the paste goes with the post');
        assert.strictEqual((await t.get(`/p/${pasteSlug}`)).status, 404, 'and its page is gone');
    });

    await check('the paste a deleted post takes with it sends community.paste.deleted once, with the audience it had', async () => {
        const events = require('../server/events');
        events.init(t.db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
        try {
            const queued = async () => (await t.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
                .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
            // The reader posts here: the poster has used up the minute's posts.
            const four = await picture('four.png', reader.subject_id);
            const r = await post({ text: 'Another picture to take back', pictures: [{ media_id: four, alt: 'Take this back too' }] }, readerJwt);
            assert.strictEqual(r.status, 201, r.text);
            const pasteSlug = r.json().paste.slug;
            const made = (await queued()).filter((e) => e.event_type === 'community.paste.created' && e.payload.paste_id === pasteSlug);
            assert.strictEqual(made.length, 1);
            assert.strictEqual(made[0].visibility, 'public', 'the paste was announced in public');
            // Twice at once: one delete, one event.
            const gone = await Promise.all([1, 2].map(() => call(`/api/v1/posts/${r.json().post_id}`, { method: 'DELETE', token: readerJwt })));
            assert.ok(gone.some((g) => g.status === 200), gone.map((g) => g.text).join(' | '));
            const del = (await queued()).filter((e) => e.event_type === 'community.paste.deleted' && e.payload.paste_id === pasteSlug);
            assert.strictEqual(del.length, 1, 'consumers that indexed the paste are told to drop it, once');
            assert.strictEqual(del[0].visibility, 'public', 'as public as it was before the delete closed it');
            assert.ok(require('openvibe-contracts').validate('community.paste.deleted@1', del[0].payload).valid);
        } finally { events._reset(); }
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
