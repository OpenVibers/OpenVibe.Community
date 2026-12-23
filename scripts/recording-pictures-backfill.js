#!/usr/bin/env node
'use strict';
/**
 * Put the AI pictures of private or deleted recordings right (12-23: hundreds were public). Asks Live, for each
 * recording that has AI pictures here, whether anyone may watch it now (GET /api/vods/<id>?fresh=1, signed out), and
 * gives its pictures the same audience through the same code the Events consumer uses (server/pastes/recording-pictures.js).
 *
 *   node scripts/recording-pictures-backfill.js            # dry run: says what would change, writes nothing
 *   node scripts/recording-pictures-backfill.js --apply    # writes it
 *
 * Live's "not found" is the answer for a private and for a deleted recording alike: both make the pictures private.
 * Any other answer (an error, a timeout, a body without a visibility) leaves that recording's pictures as they are and
 * is counted; the run then exits 1. A picture set by hand is never made more public. Safe to run twice. It prints
 * counts and recording ids only, never a paste address.
 */
const recordingPictures = require('../server/pastes/recording-pictures');

const COLUMN = { public: 'public', unlisted: 'link', private: 'private' };
const DRY = new Error('dry run: rolled back');

/** What Live says about one recording now: 'public' | 'link' | 'private', or null when it did not say. */
async function askLive(liveUrl, vodId, fetchImpl) {
    let res;
    try {
        res = await fetchImpl(`${liveUrl}/api/vods/${encodeURIComponent(vodId)}?fresh=1`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    } catch { return null; }
    if (res.status === 404 || res.status === 410) return 'private';
    if (res.status !== 200) return null;
    const body = await res.json().catch(() => null);
    const v = body && typeof body === 'object' ? (body.vod && typeof body.vod === 'object' ? body.vod : body) : null;
    if (!v || String(v.id) !== String(vodId)) return null;
    // Live answers a signed-out caller only for a recording it may watch; an older row has is_public instead.
    return COLUMN[v.visibility] || (v.visibility == null && (v.is_public === true || Number(v.is_public) === 1) ? 'public' : null);
}

async function run({ db, liveUrl, fetchImpl = globalThis.fetch, apply = false, log = console, now = () => Date.now() }) {
    const rows = await db.prepare(`SELECT id, metadata FROM pastes WHERE origin = 'ai' AND type = 'screenshot' AND deleted_at IS NULL
        AND metadata LIKE '%"vod_id":%' ORDER BY id`).all();
    const vods = [...new Set(rows.map(recordingPictures.vodOf).filter(Boolean))];
    const out = { recordings: vods.length, changed: 0, unknown: [], stale: 0, by: { public: 0, link: 0, private: 0 } };
    for (const vodId of vods) {
        const audience = await askLive(String(liveUrl).replace(/\/+$/, ''), vodId, fetchImpl);
        if (!audience) { out.unknown.push(vodId); continue; }
        out.by[audience]++;
        const change = { vodId, audience, at: new Date(now()).toISOString(), seed: false };
        let outcome = null;
        try {
            // The dry run is the same writes in a transaction that is rolled back.
            await db.tx(async () => { outcome = await recordingPictures.apply(db, change); if (!apply) throw DRY; });
        } catch (err) { if (err !== DRY) throw err; }
        if (outcome === 'pictures:stale') out.stale++;
        else if (outcome) out.changed += Number(outcome.split(':')[1]) || 0;
    }
    log.log(`${apply ? 'applied' : 'dry run'}: ${out.recordings} recording(s) with AI pictures (${out.by.public} public, ${out.by.link} unlisted, `
        + `${out.by.private} private or deleted); ${out.changed} picture(s) ${apply ? 'changed' : 'would change'}; ${out.stale} newer from Media`);
    if (out.unknown.length) log.log(`left as they are, Live did not answer: recordings ${out.unknown.join(', ')}`);
    return out;
}

if (require.main === module) {
    (async () => {
        const config = require('../server/config');
        const { openDb, closeDb } = require('../server/db');
        const db = await openDb(config);
        const apply = process.argv.includes('--apply');
        // community.paste.updated goes out for each change, through the service's outbox, as when the owner changes it.
        if (apply) require('../server/events').init(db);
        const out = await run({ db, liveUrl: config.liveUrl, apply });
        if (apply) await require('../server/events').stop();
        await closeDb();
        if (out.unknown.length) process.exitCode = 1;
    })().catch((err) => { console.error('backfill failed:', err && err.message ? err.message : err); process.exitCode = 1; });
}

module.exports = { run, askLive };
