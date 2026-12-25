'use strict';
/**
 * A migrated database for one test (ADR-035), from openvibe-sdk/testing: PGlite by default; with COMMUNITY_TEST_STORE=pg
 * (npm run test:pg) the PostgreSQL + PgBouncer containers, with roles and a schema of its own. The handle's close()
 * also drops the test database.
 */
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../../server/db');

async function testDb({ store = process.env.COMMUNITY_TEST_STORE || 'pglite', max = 4 } = {}) {
    const t = await createTestDb({ migrations: MIGRATIONS, store, service: 'community', max });
    // db.close() runs the test database's own close (PGlite: closes it; the containers: also drops its roles and
    // schema), once; that close calls the handle's original close, which is put back first.
    // A test that replays a migration file runs it as production's boot does, as the owner (server/db.js): on PGlite the
    // handle is the owner; on the containers it is the runtime role, which may not ALTER a table, so a direct one.
    t.db.asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'community-test-migrate', max: 1 });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    const own = t.db.close;
    let closing = null;
    t.db.close = () => { if (!closing) { t.db.close = own; closing = t.close(); } return closing; };
    // A migration's SQL runs as the owner, as server/db.js migrates in production: on PGlite the one handle is the
    // owner; under test:pg the serving role is DML-only, so DDL (ALTER TABLE, CREATE INDEX) needs the owner's direct
    // connection, opened for the call and closed after it.
    t.db.asOwner = async (fn) => {
        if (!t.directUrl) return await fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'community-test-owner', max: 1 });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    return t.db;
}

module.exports = { testDb };
