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
    }

    // A database that holds another schema with tables of the same names (the PostgreSQL test run gives each test
    // file one): the migration reads and changes this schema only. Unfiltered, the other schema's origin CHECK names
    // reach DROP CONSTRAINT on this schema's tables and the boot fails; or its constraints are dropped too.
    const m = await createTestDb({ migrations: before, store: 'pglite', service: 'community' });
    try {
        await m.db.exec('CREATE SCHEMA neighbour');
        for (const table of ['threads', 'posts', 'comments']) {
            await m.db.exec(`CREATE TABLE neighbour.${table} (origin text CONSTRAINT neighbour_${table}_origin CHECK (origin IN ('user')))`);
        }
        await m.db.migrate({ dir: MIGRATIONS, log: { log() {}, warn() {}, error() {} } });
        const schema = await m.db.value('SELECT current_schema()');
        for (const table of ['threads', 'posts', 'comments']) {
            assert.strictEqual(await m.db.value(`SELECT count(*)::int FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${table}' AND column_name IN ('via_name', 'via_by')`), 2, `${schema}.${table} has via_name and via_by`);
            assert.strictEqual(await m.db.value(`SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'neighbour' AND table_name = '${table}' AND column_name IN ('via_name', 'via_by')`), 0, `neighbour.${table} is left alone`);
            assert.strictEqual(await m.db.value(`SELECT count(*)::int FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'neighbour' AND c.conname = 'neighbour_${table}_origin'`), 1, `neighbour.${table} keeps its origin check`);
        }
    } finally {
        await m.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
    console.log('agent-posting migration: applies on top of every other migration, in its own schema only');
})().catch((e) => { console.error(e); process.exit(1); });
