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
            const open = again.text.match(/<a class="btn" href="([^"]+)">Open it<\/a>/);
            assert.ok(open, 'with Open it');
            const canonical = await require('../server/pastes/store').canonicalForRef(t.db, slugOf(firstAt));
            assert.strictEqual(slugOf(open[1]), canonical, 'Open it goes to the paste already there');
            assert.match(again.text, /<button class="btn btn-primary" type="submit" name="keep_both" value="1">Create another<\/button>/);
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
    } finally {
        await t.close();
        done();
    }
})().catch((e) => { console.error(e); process.exit(1); });
