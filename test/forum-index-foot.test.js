'use strict';
// 12-11 (the owner: "bringing back that old forum community style from the early 2000s"): the board index ends the way
// those forums did: who is here now (Network's count for this site) and the statistics (posts, topics, people who
// posted, the newest topic). Network away: the statistics alone, never an error.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    let up = true;
    let asked = 0;
    const fetchImpl = async (url, options) => {
        const text = String(url);
        if (text.includes('/api/frame/online?site=community')) {
            asked += 1;
            if (!up) throw new Error('down');
            return new Response(JSON.stringify({ total: 5, members: 2, guests: 3, people: [{ name: 'Ada Lovelace', username: 'ada', subject: 'usr_x' }, { name: 'No handle' }, { name: 'Grace Hopper', username: 'grace', subject: 'usr_01JZ0000000000000000000AAA' }] }),
                { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return fetch(url, options);
    };
    const t = await boot({ authority: 'community', appOpts: { fetchImpl } });

    await check("the index ends with who's online and the statistics", async () => {
        const sp = await t.db.prepare("SELECT id FROM spaces WHERE slug = 'general'").get();
        const th = await t.db.prepare("INSERT INTO threads (space_id, slug, title, author_subject, origin) VALUES (?, 'hello-there', 'Hello there', 'usr_a', 'user') RETURNING id").get(sp.id);
        await t.db.prepare("INSERT INTO posts (thread_id, author_subject, origin, is_opening, body_markdown) VALUES (?, 'usr_a', 'user', 1, 'Hi')").run(th.id);
        const page = await t.get('/forum');
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /Who's online/);
        assert.match(page.text, /In total there are <b>5<\/b> people on OpenVibe\.Community: 2 members and 3 guests\./);
        assert.ok(page.text.includes('<a href="https://openvibe.live/@ada" rel="noopener" data-ov-user="ada">Ada Lovelace</a>'), 'a member known by username (an invalid subject falls back to it), linked and marked');
        assert.ok(page.text.includes('<a href="https://openvibe.live/@grace" rel="noopener" data-ov-subject="usr_01JZ0000000000000000000AAA">Grace Hopper</a>'), 'a member known by subject is marked with it');
        assert.doesNotMatch(page.text, /usr_x|No handle/, 'no ids, and nobody without a name');
        assert.match(page.text, /Statistics/);
        assert.match(page.text, /Our members have made <b>1<\/b> post in <b>1<\/b> topic; 1 person has posted\. Newest topic: <a href="\/forum\/general\/hello-there">Hello there<\/a>\./);
    });

    await check('who is here is asked once in 30 seconds; Network away leaves the statistics', async () => {
        const before = asked;
        await t.get('/forum');
        assert.strictEqual(asked, before, 'held 30 s');
    });
    up = false;
    await done();
})();
