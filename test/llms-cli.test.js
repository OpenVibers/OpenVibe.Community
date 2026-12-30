'use strict';
// Task BA: Community MCP discovery, command-line recipes executed on fixtures, and llms agent links.
const assert = require('assert');
const { execFileSync } = require('child_process');
const { boot, check, done } = require('./helpers/app');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());

(async () => {
    const t = await boot({ appOpts: { forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } } });
    try {
        const alex = t.network.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
        const alexJwt = t.network.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
        const ins = t.db.prepare(`INSERT INTO pastes (slug, owner_subject, type, title, content, language, visibility, screenshot_url, views, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        await ins.run('cli-note-42', alex.subject_id, 'paste', 'CLI paste fixture', 'const answer = 42;\n', 'javascript', 'public', null, 3, '2026-12-17 10:00:00', '2026-12-17 10:00:00');
        await ins.run('secret-cli-note', alex.subject_id, 'paste', 'Secret CLI fixture', 'do not list', 'text', 'private', null, 0, '2026-12-17 11:00:00', '2026-12-17 11:00:00');
        const pastesRes = await t.get('/api/pastes?limit=5');
        assert.ok(pastesRes.json().pastes.length > 0, 'paste fixture is in the public list');

        const threadRes = await t.get('/api/v1/spaces/general/threads', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'CLI thread fixture', body: 'Hello from fixtures.' }),
            cookies: [`ov_token=${alexJwt}`],
        });
        assert.strictEqual(threadRes.status, 201, threadRes.text);
        const thread = threadRes.json().thread;

        await check('MCP card and agent descriptor advertise the network MCP server', async () => {
            const agent = await t.get('/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = agent.json();
            assert.strictEqual(manifest.id, 'community');
            assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' });

            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const mcp = await t.get(path);
                assert.strictEqual(mcp.status, 200, path);
                assert.match(mcp.headers.get('content-type') || '', /^application\/json/);
                assert.strictEqual(mcp.headers.get('cache-control'), 'public, max-age=3600');
                const card = mcp.json();
                assert.strictEqual(card.site, 'openvibe.community');
                assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), path);
                assert.strictEqual(card.agentCard, 'https://openvibe.community/.well-known/agent.json');
                assert.strictEqual(card.llms, 'https://openvibe.community/llms.txt');
                assert.strictEqual(card.network_map, 'https://openvibe.network/llms.txt');
            }
        });

        await check('documented CLI recipes run on pastes, spaces, threads fixtures and home Markdown', async () => {
            const pastes = pastesRes.json();
            const pasteOut = jq('.pastes | map({slug, title})', pastesRes.text);
            assert.deepStrictEqual(pasteOut, pastes.pastes.map(({ slug, title }) => ({ slug, title })), 'pastes selector matches fixture');
            assert.ok(pasteOut.some((p) => p.slug === 'cli-note-42' && p.title === 'CLI paste fixture'));
            assert.ok(!pasteOut.some((p) => p.slug === 'secret-cli-note'), 'private paste stays out');

            const spacesRes = await t.get('/api/v1/spaces');
            assert.strictEqual(spacesRes.status, 200);
            const spaces = spacesRes.json();
            const spaceOut = jq('.spaces | map(.slug)', spacesRes.text);
            assert.deepStrictEqual(spaceOut, spaces.spaces.map((s) => s.slug), 'spaces selector matches fixture');
            assert.ok(spaceOut.includes('general'));

            const threadsRes = await t.get('/api/v1/spaces/general/threads?limit=5');
            assert.strictEqual(threadsRes.status, 200);
            const threads = threadsRes.json();
            const threadOut = jq('.threads | map({slug, title})', threadsRes.text);
            assert.deepStrictEqual(threadOut, threads.threads.map(({ slug, title }) => ({ slug, title })), 'threads selector matches fixture');
            assert.ok(threadOut.some((th) => th.slug === thread.slug && th.title === 'CLI thread fixture'));

            const md = await t.get('/', { headers: { accept: 'text/markdown' } });
            assert.strictEqual(md.status, 200);
            assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok(md.text.includes('canonical: "https://openvibe.community/"'), 'home Markdown twin names its canonical');
            assert.ok(md.text.includes('# Share code, logs or screenshots'), 'home Markdown twin answers with the public page');
        });

        await check('llms.txt has one Command line block, agent links and Optional last; llms-full keeps recipes first', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            const text = r.text;
            assert.strictEqual((text.match(/## Command line/g) || []).length, 1, 'one Command line section');
            assert.ok(text.includes('curl -fsS "https://openvibe.community/api/pastes?limit=5" | jq \'.pastes | map({slug, title})\''), 'pastes recipe');
            assert.ok(text.includes('curl -fsS "https://openvibe.community/api/v1/spaces" | jq \'.spaces | map(.slug)\''), 'spaces recipe');
            assert.ok(text.includes('curl -fsS "https://openvibe.community/api/v1/spaces/general/threads?limit=5" | jq \'.threads | map({slug, title})\''), 'threads recipe');
            assert.ok(text.includes('-fsS -H "Accept: text/markdown" "https://openvibe.community/"'), 'Markdown recipe');
            assert.ok(text.includes('https://openvibe.community/.well-known/agent.json'), 'agent descriptor linked');
            assert.ok(text.includes('https://openvibe.community/.well-known/mcp.json'), 'MCP card linked');
            assert.ok(text.includes('https://openvibe.community/openapi.json'), 'OpenAPI linked');
            assert.ok(text.includes('https://openvibe.network/agents'), 'network front door linked');
            assert.ok(text.includes('```\n\n## Optional\n'), 'Command line ends before Optional');
            assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === text.indexOf('\n## Optional\n'), 'Optional remains last');
            assert.ok(!text.includes('secret-cli-note') && !text.includes('Secret CLI fixture'), 'private paste does not leak');
            assert.ok(!text.includes('/auth/'), 'private auth path absent');

            const full = await t.get('/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.strictEqual((full.text.match(/## Command line/g) || []).length, 1, 'one Command line section in full text');
            assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## Content labels'), 'recipes come before page content');
            assert.ok(full.text.includes('curl -fsS "https://openvibe.community/api/v1/spaces" | jq \'.spaces | map(.slug)\''), 'full text carries recipes');
            assert.ok(full.text.includes('### CLI paste fixture'), 'public paste is in full text');
            assert.ok(!full.text.includes('secret-cli-note') && !full.text.includes('Secret CLI fixture'), 'private paste stays out of full text');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
