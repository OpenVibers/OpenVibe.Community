'use strict';
/**
 * New paste, Lock it and Burn after reading (audit 12-24): a locked paste is kept until its owner deletes it, so with
 * Lock it on the Burn switch is turned off and greyed out, with a line saying why, and comes back as it was when Lock
 * it is turned off. A burn that is still on when a locked paste is sent goes with it, so the server's refusal is
 * shown, never dropped. This drives the real community.js on the real /new page (linkedom; the Locker is
 * openvibe-sdk's, so the envelope is real) and sends exactly what the page sent to the real API.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const locker = require('openvibe-sdk/locker');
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

/** Loads /new as a signed-in person and runs community.js; `sent` collects each /api/pastes body the page posts. */
function openPage(html) {
    const { window, document } = parseHTML(html);
    const form = document.querySelector('form[data-new-paste]');
    assert.ok(form, 'the new paste form');
    addElements(form);
    const sent = [];
    let settle = null;
    const win = {
        document, location: { href: 'https://openvibe.community/new', search: '', pathname: '/new', hash: '' },
        history: { replaceState() {}, pushState() {} },
        fetch: (url, opts) => { sent.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null }); if (settle) settle(); return new Promise(() => {}); },
        FormData: class { append() {} }, XMLHttpRequest: class {}, AbortController, URL, URLSearchParams,
        Event: window.Event, CustomEvent: window.CustomEvent,
        innerHeight: 800, getComputedStyle: () => ({ lineHeight: '20', paddingTop: '0', paddingBottom: '0' }),
        addEventListener() {}, setTimeout, clearTimeout, console, Promise, JSON, Object, Array, String, Number, Math, Error, RegExp, Date, Uint8Array,
        btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
        OVLocker: { ensure: async () => {}, publicKeys: async () => ({ ecdh: null }), seal: (doc, opts) => locker.seal(doc, opts) },
    };
    win.window = win; win.self = win;
    vm.createContext(win);
    vm.runInContext(SRC, win, { filename: 'community.js' });
    const el = (name) => form.querySelector(`[name="${name}"]`);
    const toggle = (name, on) => { el(name).checked = on; el(name).dispatchEvent(new window.Event('change')); };
    const note = form.querySelector('[data-lock-burn-note]');
    const status = form.querySelector('[data-status]');
    const submit = () => new Promise((resolve, reject) => {
        const late = setTimeout(() => reject(new Error(`nothing was sent: ${status.textContent}`)), 5000);
        settle = () => { clearTimeout(late); resolve(); };
        form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    });
    return { form, el, toggle, note, submit, sent };
}

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 }, appOpts: { startSharingWorker: false } });
    const alex = t.network.addUser({ network_user_id: 61, username: 'alex', display_name: 'Alex' });
    const asAlex = [`ov_token=${t.network.sign({ id: 61, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' })}`];
    const newPage = await t.get('/new', { cookies: asAlex });
    assert.strictEqual(newPage.status, 200, newPage.text);

    await check('Lock it turns Burn after reading off and greys it out with a line saying why; turned off, Burn comes back as it was', async () => {
        const page = openPage(newPage.text);
        assert.ok(page.note && page.note.hidden, 'the line is hidden while the paste is not locked');
        page.toggle('burn_after_read', true);
        page.toggle('lock_it', true);
        assert.strictEqual(page.el('burn_after_read').checked, false, 'Burn is off');
        assert.strictEqual(page.el('burn_after_read').disabled, true, 'and cannot be turned on');
        assert.strictEqual(page.note.hidden, false, 'the line says why');
        assert.match(page.note.textContent, /cannot burn after reading/);
        page.toggle('lock_it', false);
        assert.strictEqual(page.el('burn_after_read').disabled, false);
        assert.strictEqual(page.el('burn_after_read').checked, true, 'the person\'s choice is back');
        assert.strictEqual(page.note.hidden, true);
    });

    await check('a locked paste goes out without Burn, and is made; a Burn still on goes with it and the server says no', async () => {
        const page = openPage(newPage.text);
        page.el('content').value = 'sealed words';
        page.toggle('burn_after_read', true);
        page.toggle('lock_it', true);
        for (const r of page.form.querySelectorAll('input[name="lock_kind"]')) { r.checked = r.value === 'link'; r.toggleAttribute('checked', r.checked); }
        await page.submit();
        const quiet = page.sent.find((s) => s.url === '/api/pastes').body;
        assert.strictEqual(quiet.locked, true);
        assert.ok(!('burn_after_read' in quiet), 'Burn was turned off');
        const made = await t.get('/api/pastes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(quiet), cookies: asAlex });
        assert.strictEqual(made.status, 201, made.text);
        assert.strictEqual(made.json().paste.burn_after_read, false);

        page.el('burn_after_read').disabled = false;
        page.el('burn_after_read').checked = true;
        await page.submit();
        const loud = page.sent.filter((s) => s.url === '/api/pastes').pop().body;
        assert.strictEqual(loud.burn_after_read, true, 'a Burn still on is sent');
        const refused = await t.get('/api/pastes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(loud), cookies: asAlex });
        assert.strictEqual(refused.status, 400);
        assert.match(refused.text, /A locked paste cannot burn after reading/);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
