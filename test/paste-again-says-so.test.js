'use strict';
// Pasting text you posted before (audit 12-24): the paste already there was made with its own visibility, burn and
// title, so New paste no longer opens it as if it were this one. The page says "You already pasted this" with Open it
// and Create another; Create another makes a new paste with this form's settings. Both the page script and the form
// posted without a script do this.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const { boot, check, done } = require('./helpers/app');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'community.js'), 'utf8');

/** linkedom has no HTMLFormElement.elements: name lookups, with a radio group's checked value, as a browser has. */
function addElements(form) {
    Object.defineProperty(form, 'elements', {
        get() {
            return new Proxy({}, {
                get(_, name) {
                    const all = Array.from(form.querySelectorAll('[name]')).filter((n) => n.getAttribute('name') === String(name));
                    if (!all.length) return undefined;
                    if (all.length === 1 || all[0].type !== 'radio') return all[0];
                    const on = all.find((r) => r.checked);
                    return { value: on ? on.value : '', length: all.length, forEach: (fn) => all.forEach(fn) };
                },
            });
        },
    });
}

const tick = () => new Promise((r) => setTimeout(r, 20));

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 }, appOpts: { startSharingWorker: false } });
    const alex = t.network.addUser({ network_user_id: 91, username: 'alex', display_name: 'alex' });
    const cookies = [`ov_token=${t.network.sign({ id: 91, subject_id: alex.subject_id, username: 'alex', display_name: 'alex', role: 'user' })}`];
    const postNew = (fields) => t.get('/new', { method: 'POST', cookies, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
    const rowOf = async (slug) => await t.db.prepare('SELECT title, visibility, burn_after_read FROM pastes WHERE slug = ?').get(slug);
    const slugOf = (location) => decodeURIComponent(String(location).replace(/^\/p\//, ''));

    try {
        await check('without a script: the same text again says so, and Create another makes it with the new settings', async () => {
            const first = await postNew({ title: 'Notes', content: 'SAME-TEXT-NO-JS', visibility: 'public' });
            assert.strictEqual(first.status, 303, first.text.slice(0, 200));
            const firstAt = first.headers.get('location');
            const again = await postNew({ title: 'Notes, for one reader', content: 'SAME-TEXT-NO-JS', visibility: 'unlisted', burn_after_read: '1' });
            assert.strictEqual(again.status, 200, 'the form comes back instead of opening the old paste');
            assert.ok(again.text.includes('You already pasted this.'), 'it says so');
            const open = again.text.match(/<a class="ovk-btn ovk-btn--quiet" href="([^"]+)">Open it<\/a>/);
            assert.ok(open, 'with Open it');
            const canonical = await require('../server/pastes/store').canonicalForRef(t.db, slugOf(firstAt));
            assert.strictEqual(slugOf(open[1]), canonical, 'Open it goes to the paste already there');
            assert.match(again.text, /<button class="ovk-btn ovk-btn--primary" type="submit" name="keep_both" value="1">Create another<\/button>/);
            // The notice wears the shared picker's duplicate row (wraps, 44 px on touch), whose styles this page loads,
            // so the home page's stylesheet budget carries no rules of its own for it.
            assert.match(again.text, /<div class="ov-upload__duplicate-actions" role="status" data-dup-notice data-dup-for="text"><p class="ov-upload__duplicate-note">/);
            assert.match(again.text, /<link[^>]+href="[^"]*ov-upload\.css[^"]*"/, 'the page loads the picker\'s styles');
            assert.match(again.text, /<link[^>]+href="[^"]*kit\.css[^"]*"/, 'and the kit\'s buttons');
            assert.ok(again.text.includes('value="Notes, for one reader"'), 'the form keeps the new title');
            const made = await postNew({ title: 'Notes, for one reader', content: 'SAME-TEXT-NO-JS', visibility: 'unlisted', burn_after_read: '1', keep_both: '1' });
            assert.strictEqual(made.status, 303, made.text.slice(0, 200));
            assert.notStrictEqual(made.headers.get('location'), firstAt, 'a new paste');
            const row = await rowOf(slugOf(made.headers.get('location')));
            assert.deepStrictEqual([row.title, row.visibility, Number(row.burn_after_read)], ['Notes, for one reader', 'unlisted', 1]);
        });

        await check('with the script: the same text again does not open the old paste; Create another sends keep_both', async () => {
            const page = await t.get('/new', { cookies });
            assert.strictEqual(page.status, 200);
            const { window, document } = parseHTML(page.text);
            window.HTMLElement.prototype.scrollIntoView = function () {};
            window.HTMLElement.prototype.focus = function () {};
            const form = document.querySelector('form[data-new-paste]');
            addElements(form);
            const sent = [];
            const answers = [{ id: 1, slug: 'old-one', url: '/p/old-one', duplicate: true }, { id: 2, slug: 'new-one', url: '/p/new-one' }];
            const location = { href: 'https://openvibe.community/new', search: '', pathname: '/new', hash: '' };
            const win = {
                document, location, history: { replaceState() {}, pushState() {} },
                fetch: (url, opts) => {
                    if (url !== '/api/pastes') return new Promise(() => {});
                    sent.push(JSON.parse(opts.body));
                    const body = JSON.stringify(answers.shift());
                    return Promise.resolve({ ok: true, status: 201, text: () => Promise.resolve(body) });
                },
                FormData: class {}, XMLHttpRequest: class {}, AbortController, URL, URLSearchParams,
                Event: window.Event, CustomEvent: window.CustomEvent,
                innerHeight: 800, getComputedStyle: () => ({ lineHeight: '20', paddingTop: '0', paddingBottom: '0' }),
                addEventListener() {}, setTimeout, clearTimeout, console, Promise, JSON, Object, Array, String, Number, Math, Error, RegExp, Date,
            };
            win.window = win; win.self = win;
            vm.createContext(win);
            vm.runInContext(SRC, win, { filename: 'community.js' });
            form.elements.content.value = 'SAME-TEXT';
            form.elements.title.value = 'Again';
            form.elements.burn_after_read.checked = true;
            for (const r of Array.from(form.querySelectorAll('input[name="visibility"]'))) r.checked = r.value === 'unlisted';
            form.dispatchEvent(new window.Event('submit', { cancelable: true }));
            await tick();
            assert.strictEqual(sent.length, 1);
            assert.ok(!sent[0].keep_both, 'the first send asks to reuse');
            assert.strictEqual(location.href, 'https://openvibe.community/new', 'the old paste is not opened');
            const notice = form.querySelector('[data-dup-notice]');
            assert.ok(notice && notice.textContent.includes('You already pasted this.'), 'it says so');
            const open = Array.from(notice.querySelectorAll('a')).find((a) => a.textContent === 'Open it');
            assert.ok(open && open.getAttribute('href') === '/p/old-one', 'Open it goes to the paste already there');
            const another = Array.from(notice.querySelectorAll('button')).find((b) => b.textContent === 'Create another');
            assert.ok(another, 'and Create another');
            another.dispatchEvent(new window.Event('click'));
            await tick();
            assert.strictEqual(sent.length, 2, 'Create another sends again');
            assert.deepStrictEqual([sent[1].keep_both, sent[1].visibility, sent[1].burn_after_read, sent[1].title], [true, 'unlisted', true, 'Again']);
            assert.strictEqual(location.href, '/p/new-one', 'and opens the new paste');
            assert.ok(!form.querySelector('[data-dup-notice]'), 'the notice is gone');
        });
        // duplicate-receipt-after-mode-change (review of #795): the answer to one draft arriving after the person moved to
        // another (text to a picture, a picture to text), or a mode change after the notice, must never put a notice for
        // the old draft on the new one, nor let its Create another send keep_both for the new one.
        /** The page script on a /new page, with fetch and the image upload held until the test answers them. */
        const mount = (html) => {
            const { window, document } = parseHTML(html);
            window.HTMLElement.prototype.scrollIntoView = function () {};
            window.HTMLElement.prototype.focus = function () {};
            const form = document.querySelector('form[data-new-paste]');
            addElements(form);
            const texts = []; const shots = []; const preflights = []; let onFile = null;
            const location = { href: 'https://openvibe.community/new', search: '', pathname: '/new', hash: '' };
            class FakeFormData { constructor() { this.entries = []; } append(k, v) { this.entries.push([k, v]); } has(k) { return this.entries.some((e) => e[0] === k); } }
            class FakeXHR { constructor() { this.upload = {}; } open() {} send(fd) { shots.push({ xhr: this, fd }); } }
            const win = {
                document, location, history: { replaceState() {}, pushState() {} },
                fetch: (url, opts) => {
                    if (url !== '/api/pastes') return new Promise(() => {});
                    return new Promise((resolve) => texts.push({ json: JSON.parse(opts.body), answer: (out) => { const body = JSON.stringify(out); resolve({ ok: true, status: 201, text: () => Promise.resolve(body) }); } }));
                },
                OVUpload: {
                    progress: () => ({ update() {} }),
                    picker: (_root, opts) => { onFile = opts.onFile; return { add() {} }; },
                    // Held open until the test answers it: onDuplicate fires late and the promise then settles, as
                    // openvibe-shared ov-upload.js preflight does when its lookup answers.
                    preflight: (file, _lookup, _row, callbacks) => new Promise((settle) => preflights.push({ file, callbacks, settle })),
                },
                FormData: FakeFormData, XMLHttpRequest: FakeXHR, AbortController, URL, URLSearchParams,
                Event: window.Event, CustomEvent: window.CustomEvent,
                innerHeight: 800, getComputedStyle: () => ({ lineHeight: '20', paddingTop: '0', paddingBottom: '0' }),
                addEventListener() {}, setTimeout, clearTimeout, console, Promise, JSON, Object, Array, String, Number, Math, Error, RegExp, Date,
            };
            win.window = win; win.self = win;
            vm.createContext(win);
            vm.runInContext(SRC, win, { filename: 'community.js' });
            const tab = (name) => form.querySelector(`[data-tab="${name}"]`).dispatchEvent(new window.Event('click'));
            const type = (text) => { form.elements.content.value = text; form.elements.content.dispatchEvent(new window.Event('input')); };
            const pick = (name) => onFile({ name, size: 4, type: 'image/png' }, document.createElement('div'));
            const submit = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
            const answerShot = (out) => { const s = shots[shots.length - 1]; s.xhr.status = 201; s.xhr.responseText = JSON.stringify(out); s.xhr.onload(); };
            const notice = () => form.querySelector('[data-dup-notice]');
            const status = () => form.querySelector('[data-status]').textContent;
            const another = () => notice() && Array.from(notice().querySelectorAll('button')).find((b) => b.textContent === 'Create another');
            const shotStatus = () => form.querySelector('[data-screenshot-status]').textContent;
            const preflightOf = (name) => { const p = preflights.find((x) => x.file.name === name); assert.ok(p, 'a preflight is running for ' + name); return p; };
            const answerPreflight = (name, out) => { const p = preflightOf(name); p.callbacks.onDuplicate(out); p.settle(); };
            const uploadAgain = (name) => preflightOf(name).callbacks.onAgain();
            return { window, form, location, texts, shots, preflights, tab, type, pick, submit, answerShot, notice, status, shotStatus, answerPreflight, uploadAgain, another };
        };

        await check('duplicate-receipt-after-mode-change: text A sent, image B chosen before the answer: no notice for A on B', async () => {
            const m = mount((await t.get('/new', { cookies })).text);
            m.type('TEXT-A');
            m.submit();
            await tick();
            assert.strictEqual(m.texts.length, 1, 'text A is on its way');
            m.tab('image'); m.pick('picture-b.png');
            m.texts[0].answer({ id: 1, slug: 'text-a', url: '/p/text-a', duplicate: true });
            await tick();
            assert.ok(!m.notice(), 'no notice: the draft on the form is not the one that came back');
            assert.ok(!/image/i.test(m.status()), 'nothing says the picture was uploaded before');
            assert.strictEqual(m.location.href, 'https://openvibe.community/new', 'nothing is opened');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 1, 'picture B goes up');
            assert.ok(!m.shots[0].fd.has('keep_both'), 'without a Create another nobody chose for it');
        });

        await check('duplicate-receipt-after-mode-change: image B sent, text A typed before the answer: no notice for B on A', async () => {
            const m = mount((await t.get('/new', { cookies })).text);
            m.pick('picture-b.png');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 1, 'picture B is on its way');
            m.tab('text'); m.type('TEXT-A');
            m.answerShot({ id: 2, slug: 'picture-b', url: '/p/picture-b', duplicate: true });
            await tick();
            assert.ok(!m.notice(), 'no notice: the draft on the form is not the one that came back');
            assert.ok(!/already/i.test(m.status()), 'nothing says this text was pasted before');
            m.submit();
            await tick();
            assert.strictEqual(m.texts.length, 1, 'text A goes');
            assert.ok(!m.texts[0].json.keep_both, 'without a Create another nobody chose for it');
        });

        await check('duplicate-receipt-after-mode-change: a notice goes away when the mode or the text changes', async () => {
            const m = mount((await t.get('/new', { cookies })).text);
            m.type('TEXT-A');
            m.submit();
            await tick();
            m.texts[0].answer({ id: 1, slug: 'text-a', url: '/p/text-a', duplicate: true });
            await tick();
            assert.ok(m.notice() && m.notice().textContent.includes('You already pasted this.'), 'the notice for text A');
            const stale = m.another();
            m.tab('image');
            assert.ok(!m.notice(), 'switching to Screenshot removes it');
            m.pick('picture-b.png');
            stale.dispatchEvent(new m.window.Event('click'));
            await tick();
            assert.strictEqual(m.shots.length, 0, 'a kept reference to the old Create another sends nothing for picture B');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 1);
            assert.ok(!m.shots[0].fd.has('keep_both'), 'picture B goes without keep_both');

            const n = mount((await t.get('/new', { cookies })).text);
            n.type('TEXT-A');
            n.submit();
            await tick();
            n.texts[0].answer({ id: 1, slug: 'text-a', url: '/p/text-a', duplicate: true });
            await tick();
            assert.ok(n.notice(), 'the notice for text A');
            n.type('TEXT-A, changed');
            assert.ok(!n.notice(), 'editing the text removes it');
            n.submit();
            await tick();
            assert.ok(!n.texts[1].json.keep_both, 'the edited text goes without keep_both');
        });

        await check('duplicate-receipt-after-mode-change: the notice of the form posted without a script is for its text only', async () => {
            await postNew({ title: 'Native', content: 'NATIVE-SAME', visibility: 'public' });
            const again = await postNew({ title: 'Native', content: 'NATIVE-SAME', visibility: 'public' });
            const m = mount(again.text);
            assert.ok(m.notice(), 'the page notice is there when the script starts');
            m.tab('image');
            assert.ok(!m.notice(), 'switching to Screenshot removes it');
            m.tab('text');
            m.submit();
            await tick();
            assert.ok(!m.texts[0].json.keep_both, 'back on the text, nothing is sent as Create another');
            assert.ok(again.text.includes('data-dup-for="text"'), 'the page marks its notice as the text draft\'s');
        });

        // preflight-duplicate-after-new-picture: the duplicate check for picture A is still on its way when picture B is
        // picked. Its late answer must not mark B as a duplicate (which blocks B's submit) nor say B was uploaded before.
        await check('preflight-duplicate-after-new-picture: a late duplicate answer for picture A does not block picture B', async () => {
            const m = mount((await t.get('/new', { cookies })).text);
            m.pick('picture-a.png');
            m.pick('picture-b.png');
            m.answerPreflight('picture-a.png', { address: '/p/picture-a', url: '/p/picture-a', slug: 'picture-a' });
            await tick();
            assert.ok(!/already uploaded/i.test(m.shotStatus()), 'nothing says picture B was uploaded before');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 1, 'picture B goes up: the late answer for A does not block it');
            assert.ok(!m.shots[0].fd.has('keep_both'), 'and without keep_both: nobody chose Upload again for B');
        });

        await check('preflight-duplicate-after-new-picture: the current picture\'s own duplicate answer still blocks its submit', async () => {
            const m = mount((await t.get('/new', { cookies })).text);
            m.pick('picture-b.png');
            m.answerPreflight('picture-b.png', { address: '/p/picture-b', url: '/p/picture-b', slug: 'picture-b' });
            await tick();
            assert.ok(/already uploaded/i.test(m.shotStatus()), 'it says picture B was uploaded before');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 0, 'picture B waits for Open it, Use that one, or Upload again');
        });

        // same-picture-tab-return (review of #886 on 1778be13): a tab change leaves the same picture chosen, so the answer
        // for it, arriving while Text is shown, still holds when the person comes back to Screenshot and presses Create.
        await check('same-picture-tab-return: picture A\'s duplicate answer while Text is shown still blocks A on return', async () => {
            const m = mount((await t.get('/new', { cookies })).text);
            m.pick('picture-a.png');
            m.tab('text');
            m.answerPreflight('picture-a.png', { address: '/p/picture-a', url: '/p/picture-a', slug: 'picture-a' });
            await tick();
            m.tab('image');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 0, 'picture A is not sent again: nobody chose Upload again');
            assert.ok(/already uploaded/i.test(m.shotStatus()), 'it says picture A was uploaded before');
            assert.ok(!/Uploading your image/.test(m.status()), 'and does not say it is uploading');
            m.uploadAgain('picture-a.png');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 1, 'Upload again in A\'s row, then Create, sends it');
            assert.ok(m.shots[0].fd.has('keep_both'), 'as the copy that was chosen');
        });

        await check('same-picture-tab-return: A replaced by B: A\'s late answer and its Upload again leave B alone', async () => {
            const m = mount((await t.get('/new', { cookies })).text);
            m.pick('picture-a.png');
            m.pick('picture-b.png');
            m.answerPreflight('picture-a.png', { address: '/p/picture-a', url: '/p/picture-a', slug: 'picture-a' });
            m.uploadAgain('picture-a.png');
            await tick();
            assert.ok(!/another copy/i.test(m.shotStatus()), 'nothing says picture B goes up as another copy');
            m.submit();
            await tick();
            assert.strictEqual(m.shots.length, 1, 'picture B goes up');
            assert.ok(!m.shots[0].fd.has('keep_both'), 'without keep_both: Upload again was pressed for A, not B');
        });
    } finally {
        await t.close();
        done();
    }
})().catch((e) => { console.error(e); process.exit(1); });
