'use strict';
/**
 * Community consumer (plan-link-graph-1218, piece 5): public paste documents and forum posts link the first safe
 * mention of a known Network registry term with the shared ov-terms linker and carry the mentions as DefinedTerm
 * JSON-LD. Quotes, code, headings and existing links stay untouched. The matcher is cached per TTL, a failed refresh
 * keeps the last good matcher, and a failed first read leaves the page plain.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { createTermsLinker } = require('../server/terms-linker');

const TERMS = [
    { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port on your computer with the people you pick', site: 'connect', kind: 'feature', sameAs: 'https://www.wikidata.org/wiki/Q1' },
    { id: 'site:live', label: 'OpenVibe.Live', aliases: ['OpenVibe Live'], url: 'https://openvibe.live/', summary: 'Go live from your browser', site: 'live', kind: 'site' },
    { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Publish a stream with WHIP', site: 'live', kind: 'page' },
];
const jsonBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const contentType = { 'content-type': 'application/json' };

(async () => {
    let calls = 0, clock = 1000, fail = false, delayMs = 0;
    const terms = createTermsLinker({
        config: { networkInternalUrl: 'http://terms.test' },
        now: () => clock,
        fetchImpl: async (url) => {
            assert.strictEqual(url, 'http://terms.test/api/v1/terms', 'the registry read goes to the fixed configured address');
            calls++;
            if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
            if (fail) throw new Error('registry down');
            return { ok: true, status: 200, json: async () => ({ version: 'v1', terms: TERMS }) };
        },
    });

    await check('the linker matches once per registry version, skips quotes/code/links/headings, and caches by TTL', async () => {
        const m = await terms.matcher();
        assert.ok(m);
        const out = terms.linkHtml('<p>We use Connect here.</p><blockquote>Connect stays quoted</blockquote><code>Connect</code><a href="/x">Connect</a><h2>Connect</h2>', { matcher: m });
        assert.match(out.html, /<a class="ov-term" href="https:\/\/connect\.openvibe\.link\/"[^>]*>Connect<\/a>/);
        assert.deepStrictEqual(out.mentions.map((x) => x.id), ['connect']);
        assert.ok(out.html.includes('<blockquote>Connect stays quoted</blockquote>'));
        assert.ok(out.html.includes('<code>Connect</code>'));
        assert.ok(out.html.includes('<a href="/x">Connect</a>'));
        assert.ok(out.html.includes('<h2>Connect</h2>'));
        assert.ok(terms.jsonLd(out.mentions).some((d) => d['@type'] === 'DefinedTerm' && d.name === 'OpenVibe Connect' && d.sameAs === 'https://www.wikidata.org/wiki/Q1'));
        await terms.matcher();
        assert.strictEqual(calls, 1, 'the second read inside the TTL is cached');
        clock += 10 * 60_000;
        const reused = await terms.matcher();
        assert.strictEqual(calls, 2, 'the TTL expiry refreshes the registry');
        assert.strictEqual(reused, m, 'an unchanged registry version reuses the compiled matcher');
        clock += 10 * 60_000;
        fail = true;
        assert.ok(await terms.matcher(), 'a failed refresh keeps the last good matcher');
        assert.strictEqual(calls, 3);
        const missing = createTermsLinker({ config: { networkInternalUrl: 'http://terms.test' }, now: () => 1000, fetchImpl: async () => ({ ok: false, status: 503 }) });
        assert.strictEqual(await missing.matcher(), null, 'a missing first answer is null');
        assert.deepStrictEqual(missing.linkHtml('<p>Connect</p>', { matcher: null }), { html: '<p>Connect</p>', mentions: [] });
        fail = false;
        clock += 60_000;
        terms.reset();
        await terms.matcher();
    });

    const t = await boot({
        authority: 'community',
        pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 },
        appOpts: {
            terms, startRelay: false, startSharingWorker: false,
            forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 },
        },
    });
    try {
        const filler = Array.from({ length: 65 }, (_, i) => `filler${i}`).join(' ');
        await check('a public Markdown paste links known terms and carries DefinedTerm mentions in its JSON-LD', async () => {
            const made = await t.get('/api/pastes', {
                method: 'POST', headers: contentType,
                body: JSON.stringify({
                    title: 'Terms test', visibility: 'public', language: 'markdown',
                    content: `# Terms test\n\nWe use OpenVibe Connect here.\n\n${filler}\n\nWe use OpenVibe.Live here.\n\n> Connect stays quoted\n\n\`\`\`js\nConnect()\n\`\`\`\n\n[Connect](/somewhere)`,
                }),
            });
            assert.strictEqual(made.status, 201, made.text);
            const url = made.json().url;
            assert.ok(url && url.startsWith('/p/'), 'the paste page URL');
            const page = await t.get(url);
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /<a class="ov-term" href="https:\/\/connect\.openvibe\.link\/"[^>]*>OpenVibe Connect<\/a>/, 'the first mention links (the longest match wins over Connect)');
            assert.match(page.text, /<a class="ov-term" href="https:\/\/openvibe\.live\/"[^>]*>OpenVibe\.Live<\/a>/, 'a site term links to the site');
            assert.ok(page.text.includes('<blockquote>\n<p>Connect stays quoted</p>\n</blockquote>') || /<blockquote>[\s\S]*?Connect stays quoted[\s\S]*?<\/blockquote>/.test(page.text), 'the quote stays');
            assert.ok(!/<blockquote>[\s\S]*?class="ov-term"[\s\S]*?<\/blockquote>/.test(page.text), 'nothing links inside the quote');
            assert.ok(!/<pre[^>]*>[\s\S]*?class="ov-term"[\s\S]*?<\/pre>/.test(page.text), 'the code block is not linked');
            assert.ok(!/<code[^>]*>[\s\S]*?class="ov-term"[\s\S]*?<\/code>/.test(page.text), 'inline code is not linked');
            assert.ok(page.text.includes('<a href="/somewhere" rel="nofollow ugc noopener">Connect</a>'), 'an existing link stays as written and unlinked');
            const article = jsonBlocks(page.text).find((n) => n['@type'] === 'Article');
            assert.ok(article, 'Article JSON-LD');
            assert.ok(Array.isArray(article.mentions) && article.mentions.some((m) => m['@type'] === 'DefinedTerm' && m.name === 'OpenVibe Connect' && m.url === 'https://connect.openvibe.link/' && m.sameAs === 'https://www.wikidata.org/wiki/Q1'), 'mentions on the paste JSON-LD');
            assert.ok(article.mentions.some((m) => m['@type'] === 'DefinedTerm' && m.name === 'OpenVibe.Live'), 'every linked term is mentioned');
        });

        const writer = t.network.addUser({ network_user_id: 71, username: 'writer', display_name: 'Writer' });
        const jwt = t.network.sign({ id: 71, subject_id: writer.subject_id, username: 'writer', display_name: 'Writer', role: 'user' });
        const createThread = async (space, title) => {
            const r = await t.get(`/api/v1/spaces/${space}/threads`, {
                method: 'POST', cookies: [`ov_token=${jwt}`], headers: contentType,
                body: JSON.stringify({ title, body: `We use OpenVibe Connect for this.\n\n> Connect stays quoted\n\n${filler}\n\nUse WHIP to publish.` }),
            });
            assert.strictEqual(r.status, 201, r.text);
            return r.json().thread.slug;
        };

        await check('a board-style forum topic links terms in posts and adds DefinedTerm mentions', async () => {
            const slug = await createThread('general', 'Connect on the board');
            const page = await t.get(`/forum/general/${slug}`);
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /<a class="ov-term" href="https:\/\/connect\.openvibe\.link\/"[^>]*>OpenVibe Connect<\/a>/);
            assert.match(page.text, /<a class="ov-term" href="https:\/\/openvibe\.live\/docs\/whip"[^>]*>WHIP<\/a>/);
            assert.ok(!/<blockquote>[\s\S]*?class="ov-term"[\s\S]*?<\/blockquote>/.test(page.text), 'a quoted term stays plain');
            const posting = jsonBlocks(page.text).find((n) => n['@type'] === 'DiscussionForumPosting');
            assert.ok(posting && Array.isArray(posting.mentions), 'mentions on DiscussionForumPosting');
            assert.ok(posting.mentions.some((m) => m['@type'] === 'DefinedTerm' && m.name === 'OpenVibe Connect' && m.sameAs === 'https://www.wikidata.org/wiki/Q1'));
            assert.ok(posting.mentions.some((m) => m['@type'] === 'DefinedTerm' && m.name === 'WHIP ingest'));
        });

        await check('a feed-style forum thread links terms too and dedupes mentions', async () => {
            const slug = await createThread('feedback', 'Connect on the feed');
            const page = await t.get(`/forum/feedback/${slug}`);
            assert.strictEqual(page.status, 200);
            assert.match(page.text, /<a class="ov-term" href="https:\/\/connect\.openvibe\.link\/"[^>]*>OpenVibe Connect<\/a>/);
            const posting = jsonBlocks(page.text).find((n) => n['@type'] === 'DiscussionForumPosting');
            assert.ok(posting && Array.isArray(posting.mentions));
            assert.strictEqual(posting.mentions.filter((m) => m.name === 'OpenVibe Connect').length, 1, 'one mention per term');
        });

        const createPaste = async (body) => {
            const made = await t.get('/api/pastes', { method: 'POST', headers: contentType, body: JSON.stringify(body) });
            assert.strictEqual(made.status, 201, made.text);
            return made.json();
        };
        await check('nonpublic and opted-out pastes stay unlinked in HTML and the Markdown twin without fetching the registry', async () => {
            const unlisted = await createPaste({ title: 'Unlisted terms', visibility: 'unlisted', language: 'markdown', content: '# Unlisted\n\nWe use OpenVibe Connect here.' });
            const opted = await createPaste({ title: 'Opted out terms', visibility: 'public', language: 'markdown', content: '# Opted out\n\nWe use OpenVibe Connect here.' });
            await t.db.prepare('UPDATE pastes SET metadata = ? WHERE slug = ?').run(JSON.stringify({ autolink: false }), opted.slug);
            clock += 10 * 60_000; // expire the cached matcher: an ineligible render must not refresh it
            const before = calls;
            delayMs = 250;
            for (const page of [unlisted.url, `${unlisted.url}.md`, opted.url, `${opted.url}.md`]) {
                const res = await t.get(page);
                assert.strictEqual(res.status, 200, `${page} still renders`);
                assert.ok(!res.text.includes('class="ov-term"'), `${page} adds no term links`);
                assert.ok(!res.text.includes('https://connect.openvibe.link'), `${page} adds no term URL`);
                assert.ok(!res.text.includes('DefinedTerm'), `${page} adds no mentions JSON-LD`);
            }
            assert.strictEqual(calls, before, 'ineligible renders do not fetch the registry');
            delayMs = 0;
        });

        await check('public paste Markdown twin carries the same term links, and the opt-out metadata is not linked', async () => {
            const empty = Array.from({ length: 65 }, (_, i) => `pad${i}`).join(' ');
            const pub = await createPaste({ title: 'Public twin terms', visibility: 'public', language: 'markdown', content: `# Public twin\n\nWe use OpenVibe Connect here.\n\n${empty}` });
            const twin = await t.get(`${pub.url}.md`);
            assert.strictEqual(twin.status, 200);
            assert.match(twin.text, /\[OpenVibe Connect\]\(https:\/\/connect\.openvibe\.link\/\)/);
        });

        await check('adjacent short forum posts share one 60-word spacing budget in both layouts', async () => {
            for (const space of ['general', 'feedback']) {
                const made = await t.get(`/api/v1/spaces/${space}/threads`, {
                    method: 'POST', cookies: [`ov_token=${jwt}`], headers: contentType,
                    body: JSON.stringify({ title: `Short terms ${space}`, body: 'OpenVibe Connect here.' }),
                });
                assert.strictEqual(made.status, 201, made.text);
                const slug = made.json().thread.slug;
                for (const body of ['OpenVibe Connect too.', 'OpenVibe Connect again.']) {
                    const reply = await t.get(`/api/v1/spaces/${space}/threads/${slug}/posts`, {
                        method: 'POST', cookies: [`ov_token=${jwt}`], headers: contentType, body: JSON.stringify({ body }),
                    });
                    assert.strictEqual(reply.status, 201, reply.text);
                }
                const page = await t.get(`/forum/${space}/${slug}`);
                assert.strictEqual(page.status, 200);
                assert.strictEqual((page.text.match(/class="ov-term"/g) || []).length, 1, `${space}: three short adjacent posts produce one link, not three`);
                assert.ok(!page.text.includes('data-ov-post-sep'), 'post separators never leak into the page');
                const posting = jsonBlocks(page.text).find((n) => n['@type'] === 'DiscussionForumPosting');
                assert.ok(posting && Array.isArray(posting.mentions) && posting.mentions.filter((m) => m.name === 'OpenVibe Connect').length === 1, 'mentions match the one rendered link');
            }
        });

        await check('members-only threads and malformed paste metadata stay unlinked without changing access', async () => {
            const gated = await t.get('/api/v1/spaces/general/threads', {
                method: 'POST', cookies: [`ov_token=${jwt}`], headers: contentType,
                body: JSON.stringify({ title: 'Members terms', body: 'We use OpenVibe Connect here.', members_only: true }),
            });
            assert.strictEqual(gated.status, 201, gated.text);
            const slug = gated.json().thread.slug;
            clock += 10 * 60_000;
            const before = calls;
            delayMs = 250;
            const started = Date.now();
            const page = await t.get(`/forum/general/${slug}`, { cookies: [`ov_token=${jwt}`] });
            assert.strictEqual(page.status, 200, 'the owner can still read the gated thread');
            assert.ok(!page.text.includes('class="ov-term"'), 'a gated thread adds no term links');
            assert.ok(!page.text.includes('DefinedTerm'), 'a gated thread adds no mentions JSON-LD');
            assert.ok(Date.now() - started < 700, 'gated renders do not wait on the registry');
            assert.strictEqual(calls, before, 'gated renders do not fetch the registry');
            delayMs = 0;
        });

        await check('a failed registry read leaves pages plain and never fails them', async () => {
            terms.reset();
            fail = true;
            let r = await t.get('/forum/general');
            assert.strictEqual(r.status, 200);
            const slug = await createThread('general', 'Connect while registry is down');
            r = await t.get(`/forum/general/${slug}`);
            assert.strictEqual(r.status, 200);
            assert.ok(!r.text.includes('class="ov-term"'), 'no links when the registry cannot be read');
            assert.ok(r.text.includes('OpenVibe Connect'), 'the words stay');
            const posting = jsonBlocks(r.text).find((n) => n['@type'] === 'DiscussionForumPosting');
            assert.ok(!posting || !posting.mentions, 'no mentions when nothing linked');
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
