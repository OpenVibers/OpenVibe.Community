'use strict';
// A burn-after-reading paste's raw text goes to one reader (audit 12-24): /p/<slug>/raw counts the read first, in one
// statement, and decides from the count it gets back, as the page does. Of two reads at the same moment (the person it
// is for and a retry, or a second tab) exactly one gets the text; the other is told it was read.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 }, appOpts: { startSharingWorker: false } });
    const alex = t.network.addUser({ network_user_id: 81, username: 'alex', display_name: 'alex' });
    const sam = t.network.addUser({ network_user_id: 82, username: 'sam', display_name: 'sam' });
    const jwt = (u) => t.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username: u.username, display_name: u.username, role: 'user' });
    const reader = { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0' };
    let n = 0;
    const burnText = async () => {
        const r = await t.get('/api/pastes', {
            method: 'POST', headers: { 'content-type': 'application/json' }, cookies: [`ov_token=${jwt(alex)}`],
            body: JSON.stringify({ title: `once ${++n}`, content: `ONE-READ-${n}`, visibility: 'unlisted', burn_after_read: true }),
        });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().paste;
    };

    // Two reads at the same moment: each one's row read waits until the other has read the row too, so both start from
    // the same unread row, as two requests on two database connections can.
    const realPrepare = t.db.prepare.bind(t.db);
    const together = (count) => {
        let arrived = 0; let open; const gate = new Promise((r) => { open = r; });
        t.db.prepare = (sql) => {
            const st = realPrepare(sql);
            if (!/^SELECT \* FROM pastes WHERE (slug|public_id) = \?/.test(sql)) return st;
            return { ...st, get: async (...args) => { const row = await st.get(...args); if (++arrived >= count) open(); await gate; return row; } };
        };
        return () => { t.db.prepare = realPrepare; };
    };

    try {
        await check('two raw reads at the same moment: one gets the text, the other is told it was read', async () => {
            for (let round = 0; round < 3; round++) {
                const p = await burnText();
                const release = together(2);
                const reads = await Promise.all([0, 1].map(() => t.get(`/p/${encodeURIComponent(p.canonical_slug)}/raw`, { headers: reader, cookies: [`ov_token=${jwt(sam)}`] })))
                    .finally(release);
                const got = reads.filter((r) => r.status === 200);
                assert.strictEqual(got.length, 1, `round ${round}: ${reads.map((r) => r.status).join(', ')}`);
                assert.strictEqual(got[0].text, `ONE-READ-${n}`);
                assert.ok(reads.some((r) => r.status === 410 || r.status === 404), 'the other read is refused');
            }
        });

        await check('one raw read still gets the text, and the next one finds it gone', async () => {
            const p = await burnText();
            const first = await t.get(`/p/${encodeURIComponent(p.canonical_slug)}/raw`, { headers: reader });
            assert.strictEqual(first.status, 200, first.text);
            assert.strictEqual(first.text, `ONE-READ-${n}`);
            const again = await t.get(`/p/${encodeURIComponent(p.canonical_slug)}/raw`, { headers: reader });
            assert.ok([404, 410].includes(again.status), `again: ${again.status}`);
        });
    } finally {
        await t.close();
        done();
    }
})().catch((e) => { console.error(e); process.exit(1); });
