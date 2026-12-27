'use strict';
/**
 * A refused forum post keeps its images (audit 12-24). A new topic or reply that is sent back (a too-short title, a
 * private paste named in it) is shown again with its words, and now with its uploaded images too, ticked, so sending
 * it again posts them. Only the person's own uploads that are on no post come back; another person's upload or an
 * id that was never uploaded is left out. Both reply forms (the board topic and the feed thread) and the new-topic
 * form are checked. In the browser the kept images and the newly uploaded ones together are at most 4: over that the
 * post waits for the person to untick or remove one (community.js, driven on the refused page), none is dropped.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'community.js'), 'utf8');

/**
 * Runs community.js on a page with the image picker stubbed as openvibe-shared's queue is seen by it: `add(state)`
 * puts a new image in the queue (a 'done' one has its med_ id), `submit()` reports whether the form went and what
 * its attachments fields would send.
 */
function openForm(html, formSelector) {
    const { window, document } = parseHTML(html);
    const form = document.querySelector(formSelector);
    assert.ok(form && form.querySelector('[data-attachment-upload]'), 'the form with the image picker');
    const queue = { items: [] };
    let opts = null;
    const win = {
        document, location: { href: 'https://openvibe.community/forum', search: '', pathname: '/forum', hash: '' },
        history: { replaceState() {}, pushState() {} }, fetch: () => new Promise(() => {}),
        FormData: class { append() {} }, XMLHttpRequest: class {}, AbortController, URL, URLSearchParams,
        Event: window.Event, CustomEvent: window.CustomEvent, Map,
        innerHeight: 800, getComputedStyle: () => ({ lineHeight: '20', paddingTop: '0', paddingBottom: '0' }),
        addEventListener() {}, setTimeout, clearTimeout, console, Promise, JSON, Object, Array, String, Number, Math, Error, RegExp, Date,
        OVUpload: { queue: (root, o) => { opts = o; return queue; } },
    };
    win.window = win; win.self = win;
    vm.createContext(win);
    vm.runInContext(SRC, win, { filename: 'community.js' });
    assert.ok(opts, 'the picker was set up');
    let n = 0;
    const add = (state = 'done') => {
        const file = { name: `new-${++n}.png` };
        queue.items.push({ file, state });
        const id = ids.newId('media');
        if (state === 'done') opts.onDone(file, { attachment: { media_id: id } });
        return id;
    };
    const kept = () => [...form.querySelectorAll('input[data-attachment-kept]')];
    const untick = (box) => { box.checked = false; box.removeAttribute('checked'); };
    const status = () => form.querySelector('[data-attachment-status]').textContent;
    const submit = () => {
        const went = form.dispatchEvent(new window.Event('submit', { cancelable: true }));
        const sent = [...form.querySelectorAll('input[name="attachments"]')].filter((i) => i.type === 'hidden' || i.hasAttribute('checked')).map((i) => i.value);
        return { went, sent };
    };
    return { queue, add, kept, untick, status, submit };
}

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

    await check('kept-plus-ready-over-limit: kept and new images over 4 wait for a choice; 4 or fewer go, all of them', async () => {
        const four = [];
        for (let i = 0; i < 4; i++) four.push(await uploaded(alex, `k${i}.png`));
        const refused = await send('/forum/general/new', [['title', 'ab'], ['body', 'Four kept'], ...four.map((id) => ['attachments', id])]);
        assert.strictEqual(refused.status, 400, said(refused));
        assert.deepStrictEqual(ticked(refused.text), four);
        const formSel = 'form[action="/forum/general/new"]';

        // 4 kept + 1 new: nothing is sent, the choices stay as they were and the person is told.
        const over = openForm(refused.text, formSel);
        const extra = over.add();
        const blocked = over.submit();
        assert.strictEqual(blocked.went, false, 'the form did not go with 5 images');
        assert.match(over.status(), /Up to 4 images.*has 5.*Untick a kept image or remove a new one/);
        assert.strictEqual(over.queue.items.length, 1, 'the new image is still in the queue');
        assert.ok(over.kept().every((b) => b.hasAttribute('checked')), 'the kept images are still ticked');
        // Unticking a kept one makes room: the 3 kept and the new one all go.
        over.untick(over.kept()[0]);
        const chosen = over.submit();
        assert.strictEqual(chosen.went, true);
        assert.deepStrictEqual(chosen.sent, [...four.slice(1), extra]);

        // 3 kept + 1 new is 4: it goes with all four.
        const three = await send('/forum/general/new', [['title', 'ab'], ['body', 'Three kept'], ...four.slice(0, 3).map((id) => ['attachments', id])]);
        const fits = openForm(three.text, formSel);
        const fourth = fits.add();
        const ok = fits.submit();
        assert.strictEqual(ok.went, true);
        assert.deepStrictEqual(ok.sent, [...four.slice(0, 3), fourth]);

        // No kept images: 4 new go; a fifth waits too.
        const fresh = await t.get('/forum/general/new', { cookies: asAlex });
        const none = openForm(fresh.text, formSel);
        const news = [none.add(), none.add(), none.add(), none.add()];
        assert.deepStrictEqual(none.submit(), { went: true, sent: news });
        none.add();
        assert.strictEqual(none.submit().went, false, 'a fifth new image waits for a choice');

        // An image still uploading or failed holds the post, as before.
        for (const state of ['sending', 'failed']) {
            const held = openForm(fresh.text, formSel);
            held.add(); held.add(state);
            assert.strictEqual(held.submit().went, false, `a ${state} image holds the post`);
        }
    });

    await done(t);
})();
