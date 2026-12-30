'use strict';
/**
 * The agent-posting migration (via_name / via_by, origin 'agent') reaches a database that already runs every other
 * migration, as production's does: the SDK's migrate refuses a file numbered below one already applied ("number new
 * migrations after the last one"), so a branch's migration must sort after main's newest. Main's newest when this merged
 * was 0056: a database migrated through 0056 (without this one) is booted with the whole directory, as the deploy of
 * this change does. Numbered 0044 (its number before the merge), the boot is refused.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { MIGRATIONS } = require('../server/db');

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const mine = files.find((f) => /^\d+_agent_posting\.sql$/.test(f));
    assert.ok(mine, 'the agent-posting migration is in migrations/');

    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'community-migrations-'));
    for (const f of files) if (f !== mine && Number(f.slice(0, 4)) <= 56) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const t = await createTestDb({ migrations: before, store: 'pglite', service: 'community' });
    try {
        assert.strictEqual(await t.db.value("SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'posts' AND column_name = 'via_name'"), 0);
        const out = await t.db.migrate({ dir: MIGRATIONS, log: { log() {}, warn() {}, error() {} } });
        assert.deepStrictEqual(out.applied.map((m) => m.name || m.id).filter((n) => String(n).includes('agent_posting')).length, 1, 'the agent-posting migration is applied on the upgrade');
        for (const table of ['threads', 'posts', 'comments']) {
            assert.strictEqual(await t.db.value(`SELECT count(*)::int FROM information_schema.columns WHERE table_name = '${table}' AND column_name IN ('via_name', 'via_by')`), 2, `${table} has via_name and via_by`);
        }
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
    console.log('agent-posting migration: applies on top of every other migration');
})().catch((e) => { console.error(e); process.exit(1); });
