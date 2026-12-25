'use strict';
/**
 * Community is wired to Shared's server-side terms linker (openvibe-shared/ov-terms-linker, plan-link-graph-1218
 * piece 5). The linker's own rules and registry handling are tested in Shared; this checks only what Community says:
 * which pages are public prose (public Markdown pastes, public non-members thread pages), each page's own subject, and
 * the opt-outs. The registry is reached through the app's own fetch at the configured Network address.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const TERMS = [
    { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port', site: 'connect', kind: 'feature' },
];
const jsonBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const json = { 'content-type': 'application/json' };
const LINK = /<a class="ov-term" href="https:\/\/connect\.openvibe\.link\/"[^>]*>OpenVibe Connect<\/a>/;

(async () => {
    const asked = [];
    const fetchImpl = async (url, init) => {
        if (String(url).endsWith('/api/v1/terms')) {
            asked.push(String(url));
            const body = JSON.stringify({ version: `v${TERMS.length}`, count: TERMS.length, terms: TERMS });
            return new Response(body, { status: 200, headers: json });
        }
        return globalThis.fetch(url, init);
    };
    const t = await boot({
        authority: 'community',
        pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 },
        appOpts: {
            fetchImpl, termsLog: { warn() {} }, startRelay: false, startSharingWorker: false,
            forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 },
        },
    });
    const config = require('../server/config');
    const terms = t.app.locals.terms;
    const refresh = () => terms.refresh();
    try {
        await refresh();
        assert.deepStrictEqual(asked, [`${config.networkInternalUrl}/api/v1/terms`], 'the registry is read at the configured Network address');
        const paste = async (body) => {
            const r = await t.get('/api/pastes', { method: 'POST', headers: json, body: JSON.stringify({ language: 'markdown', ...body }) });
            assert.strictEqual(r.status, 201, r.text);
            return r.json();
        };

        await check('a public Markdown paste links terms and lists them; unlisted, opted-out and its own subject stay plain', async () => {
            const pub = await paste({ title: 'Terms', visibility: 'public', content: '# Terms\n\nWe use OpenVibe Connect here.' });
            const page = await t.get(pub.url);
            assert.match(page.text, LINK, 'public paste links');
            const article = jsonBlocks(page.text).find((n) => n['@type'] === 'Article');
            assert.ok(article.mentions.some((m) => m['@type'] === 'DefinedTerm' && m.name === 'OpenVibe Connect'), 'Article mentions');

            const unlisted = await paste({ title: 'Unlisted', visibility: 'unlisted', content: '# Unlisted\n\nWe use OpenVibe Connect here.' });
            const opted = await paste({ title: 'Opted out', visibility: 'public', content: '# Opted out\n\nWe use OpenVibe Connect here.' });
            await t.db.prepare('UPDATE pastes SET metadata = ? WHERE slug = ?').run(JSON.stringify({ autolink: false }), opted.slug);
            for (const url of [unlisted.url, opted.url]) {
                const r = await t.get(url);
                assert.strictEqual(r.status, 200);
                assert.ok(r.text.includes('OpenVibe Connect') && !r.text.includes('class="ov-term"') && !r.text.includes('DefinedTerm'), `${url} stays plain`);
            }

            // The registry names the paste by its canonical address; the paste never links to itself.
            const canonical = (page.text.match(/<link rel="canonical" href="([^"]+)"/) || [])[1];
            assert.ok(canonical && canonical.includes('/p/'), 'the paste page names its canonical address');
            TERMS.push({ id: 'self-paste', label: 'Zebra Notes', url: canonical, site: 'community', kind: 'page' });
            await refresh();
            await t.db.prepare('UPDATE pastes SET content = ? WHERE slug = ?').run('# Terms\n\nZebra Notes and OpenVibe Connect.', pub.slug);
            const self = await t.get(pub.url);
            assert.ok(self.text.includes('Zebra Notes') && !/class="ov-term"[^>]*>Zebra Notes</.test(self.text), 'the paste never links to itself');
            assert.match(self.text, LINK, 'other terms on it still link');
            TERMS.pop();
            await refresh();
        });

        const writer = t.network.addUser({ network_user_id: 71, username: 'writer', display_name: 'Writer' });
        const jwt = t.network.sign({ id: 71, subject_id: writer.subject_id, username: 'writer', display_name: 'Writer', role: 'user' });
        const thread = async (space, body) => {
            const r = await t.get(`/api/v1/spaces/${space}/threads`, { method: 'POST', cookies: [`ov_token=${jwt}`], headers: json, body: JSON.stringify(body) });
            assert.strictEqual(r.status, 201, r.text);
            return `/forum/${space}/${r.json().thread.slug}`;
        };

        await check('public thread pages link posts in both layouts; a members-only thread stays plain', async () => {
            for (const space of ['general', 'feedback']) {
                const page = await t.get(await thread(space, { title: `Terms ${space}`, body: 'We use OpenVibe Connect for this.' }));
                assert.strictEqual(page.status, 200);
                assert.match(page.text, LINK, space);
                assert.ok(!page.text.includes('data-ov-post-sep'), 'post separators never leak');
                const posting = jsonBlocks(page.text).find((n) => n['@type'] === 'DiscussionForumPosting');
                assert.ok(posting.mentions.some((m) => m.name === 'OpenVibe Connect'), `${space}: DiscussionForumPosting mentions`);
            }
            const gated = await t.get(await thread('general', { title: 'Members terms', body: 'We use OpenVibe Connect here.', members_only: true }), { cookies: [`ov_token=${jwt}`] });
            assert.strictEqual(gated.status, 200);
            assert.ok(!gated.text.includes('class="ov-term"') && !gated.text.includes('DefinedTerm'), 'a members-only thread stays plain');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
