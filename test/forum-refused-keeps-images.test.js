'use strict';
/**
 * A refused forum post keeps its images (audit 12-24). A new topic or reply that is sent back (a too-short title, a
 * private paste named in it) is shown again with its words, and now with its uploaded images too, ticked, so sending
 * it again posts them. Only the person's own uploads that are on no post come back; another person's upload or an
 * id that was never uploaded is left out. Both reply forms (the board topic and the feed thread) and the new-topic
 * form are checked.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    // Media is configured (the image field is drawn); the uploads are rows already stored, as the kit leaves them.
    const mediaObjects = { configured: true, async uploadImage() { throw new Error('not used'); } };
    const t = await boot({ pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 }, appOpts: { mediaObjects, forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 41, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 42, username: 'sam', display_name: 'Sam' });
    const asAlex = [`ov_token=${net.sign({ id: 41, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' })}`];
    const uploaded = async (owner, name) => {
        const id = ids.newId('media');
        await t.db.prepare('INSERT INTO attachments (media_id, owner_subject, filename, mime, size_bytes, url) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, owner.subject_id, name, 'image/png', 10, `https://openvibe.media/o/${id}`);
        return id;
    };
    const send = (path, fields) => {
        const body = new URLSearchParams();
        for (const [k, v] of fields) body.append(k, v);
        return t.get(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(), cookies: asAlex });
    };
    /** What a page said (its alert or heading), for a failing check. */
    const said = (r) => (r.text.match(/role="alert">[^<]*|<h1[^<]*<\/h1>/g) || []).join(' | ') || r.text.slice(0, 200);
    /** The ticked images the page drew: what its form sends next. */
    const ticked = (html) => [...html.matchAll(/<input type="checkbox" name="attachments" value="([^"]+)" checked data-attachment-kept>/g)].map((m) => m[1]);
    const attachedTo = async (postId) => (await t.db.prepare('SELECT media_id FROM attachments WHERE post_id = ? ORDER BY position').all(postId)).map((r) => r.media_id);

    await check('a new topic refused for its title shows its images again, ticked; sent again, the topic has them', async () => {
        const a = await uploaded(alex, 'a.png');
        const b = await uploaded(alex, 'b.png');
        const theirs = await uploaded(sam, 'theirs.png');
        const never = ids.newId('media');
        const refused = await send('/forum/general/new', [['title', 'ab'], ['body', 'Look at these'], ['attachments', a], ['attachments', b], ['attachments', theirs], ['attachments', never]]);
        assert.strictEqual(refused.status, 400, said(refused));
        assert.ok(refused.text.includes('Look at these'), 'the words came back');
        assert.deepStrictEqual(ticked(refused.text), [a, b], 'the images came back, only the person\'s own');
        assert.ok(refused.text.includes(`src="https://openvibe.media/o/${a}"`), 'with a thumbnail');
        assert.ok(!refused.text.includes(theirs) && !refused.text.includes(never), 'nothing else is shown');
        const again = await send('/forum/general/new', [['title', 'Two pictures'], ['body', 'Look at these'], ...ticked(refused.text).map((id) => ['attachments', id])]);
        assert.strictEqual(again.status, 303, said(again));
        const post = await t.db.prepare('SELECT p.id FROM posts p JOIN threads th ON th.id = p.thread_id WHERE th.title = ?').get('Two pictures');
        assert.deepStrictEqual(await attachedTo(post.id), [a, b]);
    });

    for (const space of ['general', 'showcase']) {
        await check(`a reply refused in ${space} shows its images again, ticked; sent again, the reply has them`, async () => {
            const made = await t.get(`/api/v1/spaces/${space}/threads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: `Thread in ${space}`, body: 'Start' }), cookies: asAlex });
            assert.strictEqual(made.status, 201, made.text);
            const slug = made.json().thread.slug;
            const own = await t.get('/api/pastes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'mine only', visibility: 'private' }), cookies: asAlex });
            assert.strictEqual(own.status, 201, own.text);
            const pic = await uploaded(alex, 'reply.png');
            const refused = await send(`/forum/${space}/${slug}/reply`, [['body', `With a picture in ${space}`], ['attachments', pic], ['pastes', own.json().slug]]);
            assert.strictEqual(refused.status, 400, said(refused));
            assert.ok(refused.text.includes(`With a picture in ${space}`), 'the words came back');
            assert.deepStrictEqual(ticked(refused.text), [pic], 'the image came back');
            const again = await send(`/forum/${space}/${slug}/reply`, [['body', `With a picture in ${space}`], ...ticked(refused.text).map((id) => ['attachments', id])]);
            assert.strictEqual(again.status, 303, said(again));
            const post = await t.db.prepare("SELECT id FROM posts WHERE body_markdown = ? ORDER BY id DESC").get(`With a picture in ${space}`);
            assert.deepStrictEqual(await attachedTo(post.id), [pic]);
        });
    }

    await done(t);
})();
