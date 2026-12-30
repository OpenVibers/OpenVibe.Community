'use strict';
// New paste, Screenshot, Burn after reading (audit 12-24): the switch shows in both modes, but the image branch of the
// submit handler sent title, description, visibility, keep_both and is_nsfw only, so the picture was stored as a plain
// public paste. This drives the real community.js on the real /new page (linkedom, a recording XMLHttpRequest), then
// sends exactly what the page sent to the real API and checks the paste: a secret slug, the badge, off /pastes, and
// gone on a second open by somebody else.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const { boot, check, done } = require('./helpers/app');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'community.js'), 'utf8');
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('BURN-SHOT-PIXELS')]);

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

/** Loads /new as a signed-in person, runs community.js, picks an image, sets the switches, presses Create. */
async function submitFromPage(html, { burn, visibility = 'public' }) {
    const { window, document } = parseHTML(html);
    const form = document.querySelector('form[data-new-paste]');
    assert.ok(form, 'the new paste form');
    addElements(form);
    let picker = null;
    const sent = [];
    class FakeFormData {
        constructor() { this.entries = []; }
        append(k, v, name) { this.entries.push([k, v, name]); }
    }
    class FakeXhr {
        constructor() { this.upload = {}; this.status = 0; this.responseText = ''; }
        open(method, url) { this.method = method; this.url = url; }
        send(fd) { sent.push({ method: this.method, url: this.url, fd }); }
    }
    const win = {
        document, location: { href: 'https://openvibe.community/new', search: '', pathname: '/new', hash: '' },
        history: { replaceState() {}, pushState() {} },
        fetch: () => new Promise(() => {}), FormData: FakeFormData, XMLHttpRequest: FakeXhr, AbortController, URL, URLSearchParams,
        Event: window.Event, CustomEvent: window.CustomEvent,
        innerHeight: 800, getComputedStyle: () => ({ lineHeight: '20', paddingTop: '0', paddingBottom: '0' }),
        addEventListener() {}, setTimeout, clearTimeout, console, Promise, JSON, Object, Array, String, Number, Math, Error, RegExp, Date,
        OVUpload: {
            picker(root, opts) { picker = opts; return { add(files) { opts.onFile(files[0], null); } }; },
            progress() { return { update() {} }; },
            preflight: () => Promise.resolve(),
        },
    };
    win.window = win; win.self = win;
    vm.createContext(win);
    vm.runInContext(SRC, win, { filename: 'community.js' });
    assert.ok(picker, 'the page made its image picker');
    const file = { name: 'shot.png', type: 'image/png', size: PNG.length };
    picker.onFile(file, null);
    form.elements.burn_after_read.checked = !!burn;
    for (const r of Array.from(form.querySelectorAll('input[name="visibility"]'))) r.checked = r.value === visibility;
    const submit = new window.Event('submit', { cancelable: true });
    form.dispatchEvent(submit);
    assert.strictEqual(sent.length, 1, 'one upload went out');
    assert.strictEqual(sent[0].url, '/api/pastes/screenshot');
    return { fields: sent[0].fd.entries, file };
}

/** The page's FormData as a real multipart body (the picked file becomes the PNG bytes). */
function realBody({ fields, file }) {
    const fd = new FormData();
    for (const [k, v] of fields) {
        if (v === file) fd.append(k, new Blob([PNG], { type: 'image/png' }), file.name);
        else fd.append(k, String(v));
    }
    fd.append('keep_both', '1'); // each check uses the same bytes on purpose
    return fd;
}

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 }, appOpts: { startSharingWorker: false } });
    const alex = t.network.addUser({ network_user_id: 31, username: 'alex', display_name: 'Alex' });
    const sam = t.network.addUser({ network_user_id: 32, username: 'sam', display_name: 'Sam' });
    const jwt = (u) => t.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username: u.username, display_name: u.display_name, role: 'user' });
    const asAlex = [`ov_token=${jwt(alex)}`];
    const asSam = [`ov_token=${jwt(sam)}`];
    const newPage = await t.get('/new', { cookies: asAlex });
    assert.strictEqual(newPage.status, 200, newPage.text);

    await check('the page sends Burn after reading with the picture when it is on, and not when it is off', async () => {
        const on = await submitFromPage(newPage.text, { burn: true });
        assert.deepStrictEqual(on.fields.filter(([k]) => k === 'burn_after_read').map(([, v]) => v), ['1']);
        const off = await submitFromPage(newPage.text, { burn: false });
        assert.ok(!off.fields.some(([k]) => k === 'burn_after_read'), 'off: not sent');
    });

    await check('a public screenshot made with Burn after reading on: a secret slug, the badge, off /pastes, gone on a second open', async () => {
        const burnt = await t.get('/api/pastes/screenshot', { method: 'POST', cookies: asAlex, body: realBody(await submitFromPage(newPage.text, { burn: true, visibility: 'public' })) });
        assert.strictEqual(burnt.status, 201, burnt.text);
        const plain = await t.get('/api/pastes/screenshot', { method: 'POST', cookies: asAlex, body: realBody(await submitFromPage(newPage.text, { burn: false, visibility: 'public' })) });
        assert.strictEqual(plain.status, 201, plain.text);
        const slug = burnt.json().slug;
        assert.match(slug, /^[a-z]+-[a-z]+-[A-Za-z0-9]{16}$/, 'a secret slug, not the guessable two words');
        assert.strictEqual(plain.json().paste.burn_after_read, false, 'without the switch: a plain public paste');
        const mine = await t.get(`/p/${encodeURIComponent(slug)}`, { cookies: asAlex });
        assert.strictEqual(mine.status, 200);
        assert.ok(mine.text.includes('burns after reading'), 'the badge is on the page');
        const plainAt = `/p/${plain.json().paste.canonical_slug}"`;
        const burntAt = `/p/${burnt.json().paste.canonical_slug}"`;
        for (const where of ['/pastes?type=images', '/pastes?type=all']) {
            const list = await t.get(where);
            assert.ok(list.text.includes(plainAt), `${where} lists the plain one`);
            assert.ok(!list.text.includes(slug) && !list.text.includes(burntAt), `${where} does not list the burning one`);
        }
        const first = await t.get(`/api/pastes/${encodeURIComponent(slug)}`, { cookies: asSam });
        assert.strictEqual(first.status, 200, 'the first open by somebody else sees it');
        assert.ok(first.json().paste.burn_after_read);
        const second = await t.get(`/api/pastes/${encodeURIComponent(slug)}`, { cookies: asSam });
        assert.ok([404, 410].includes(second.status), `the second open finds it gone (${second.status})`);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
