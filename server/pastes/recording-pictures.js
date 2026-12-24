'use strict';
/**
 * A recording's AI pictures and notes go where the recording goes (owner, 12-23). Live's AI posts what it takes from
 * a recording as public pastes (origin 'ai', metadata.vod_id): pictures (type screenshot) and, from before it only
 * posted pictures, text notes (type paste). When the recording is made private, unlisted, people-only, taken down or
 * deleted, every such paste gets the same audience, and when it is public again they come back.
 *
 *   media.object.visibility_changed / media.object.deleted   (kind vod, legacy_ref legacy:live:vod:<id>)
 *   media.vod.ready                                           seeds a recording's audience if nothing is known yet
 *
 * Media's change time orders the events: an older one that arrives late, or one that arrives twice, changes nothing.
 * A picture is never made more public than its owner (or staff) set it by hand (pastes.hand_audience). A picture
 * made before this existed that is not public, and not set so by this follow, counts as set by hand. A picture the
 * image review holds keeps its review: only the audience it will get back afterwards is lowered.
 */
const store = require('./store');

const TYPES = Object.freeze(['media.object.visibility_changed', 'media.object.deleted', 'media.vod.ready']);
const RANK = { public: 0, link: 1, people: 2, private: 3 };
const VISIBILITY = { public: 'public', link: 'unlisted', people: 'private', private: 'private' };
// Media's object visibility or share audience → what the pictures get (a people list is not copied: only the owner).
const FROM_MEDIA = { public: 'public', unlisted: 'link', link: 'link', private: 'private', people: 'private' };
const COLUMN = { public: 'public', unlisted: 'link', private: 'private' };
const HELD = ['pending', 'hidden', 'quarantined'];
const stricter = (a, b) => (RANK[a] >= RANK[b] ? a : b);
const iso = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const vodOf = (p) => { try { const m = JSON.parse(p.metadata || 'null'); return m && /^\d{1,18}$/.test(String(m.vod_id)) ? String(m.vod_id) : null; } catch { return null; } };

/** The recording an event is about and what it now says: { vodId, audience, at, seed }, or an 'ignored:*' reason. */
function changeOf(event) {
    if (event.source !== 'media') return 'ignored:source';
    const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
    if (event.event_type === 'media.vod.ready') {
        const vodId = String(p.id == null ? '' : p.id);
        const audience = FROM_MEDIA[p.audience] || FROM_MEDIA[p.visibility];
        const at = iso(event.occurred_at || event.timestamp);
        if ((p.app_id && p.app_id !== 'live') || !/^\d{1,18}$/.test(vodId) || !audience || !at) return 'ignored:payload';
        return { vodId, audience, at, seed: true };
    }
    if (p.kind !== 'vod' || (p.app_id && p.app_id !== 'live')) return 'ignored:kind';
    const m = /^legacy:live:vod:(\d{1,18})$/.exec(String(p.legacy_ref || ''));
    if (!m) return 'ignored:ref';
    const deleted = event.event_type === 'media.object.deleted';
    const audience = deleted ? 'deleted' : (FROM_MEDIA[p.audience] || FROM_MEDIA[p.visibility]);
    const at = iso(deleted ? p.deleted_at : p.changed_at) || iso(event.occurred_at || event.timestamp);
    if (!audience || !at) return 'ignored:payload';
    return { vodId: m[1], audience, at, seed: false };
}

/** Give these pictures the recording's audience (recording: public|link|private|deleted). Runs in the caller's tx. */
async function follow(db, pictures, recording) {
    const rec = recording === 'deleted' ? 'private' : recording;
    let changed = 0;
    for (const p of pictures) {
        const share = await db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(p.slug);
        const held = HELD.includes(p.review_status);
        const cur = held ? (p.review_requested_audience || COLUMN[p.review_requested_visibility] || 'private')
            : ((share && RANK[share.audience] !== undefined ? share.audience : null) || COLUMN[p.visibility] || 'private');
        const hand = p.hand_audience || (cur !== 'public' && cur !== p.followed_audience ? cur : null);
        const target = stricter(rec, hand || 'public');
        if (held) {
            await db.prepare('UPDATE pastes SET review_requested_visibility = ?, review_requested_audience = ? WHERE id = ?').run(VISIBILITY[target], target, p.id);
        } else if (target !== cur) {
            await store.setVisibility(db, p.id, VISIBILITY[target]);
            await db.prepare("UPDATE shares SET audience = ?, revision = revision + 1 WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").run(target, p.slug);
            changed++;
        }
        await db.prepare('UPDATE pastes SET hand_audience = ?, followed_audience = ? WHERE id = ?').run(hand, target, p.id);
    }
    return changed;
}

/** The AI pastes (pictures and notes) of one recording, locked for this transaction (an owner's edit waits, or is seen). */
async function picturesOf(db, vodId) {
    const rows = await db.prepare(`SELECT * FROM pastes WHERE origin = 'ai' AND deleted_at IS NULL
        AND (metadata LIKE ? OR metadata LIKE ?) ORDER BY id FOR UPDATE`).all(`%"vod_id":${vodId}%`, `%"vod_id":"${vodId}"%`);
    return rows.filter((p) => vodOf(p) === vodId);
}

// One recording at a time: an event and a create (or Undo) of one of its pastes wait for each other, so neither commits
// without having seen the other (each would otherwise read the other's write as not there yet).
const lockRecording = (db, vodId) => db.prepare('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked').get(`recording-audience:${vodId}`);

/**
 * Record what Media said about a recording (only if it is newer than what is known; a seed only when nothing is),
 * then make its pictures follow. Returns the outcome word the consumer reports.
 */
async function apply(db, change) {
    return await db.tx(async () => {
        await lockRecording(db, change.vodId);
        const kept = change.seed
            ? await db.prepare(`INSERT INTO recording_audience (vod_id, audience, changed_at) VALUES (?, ?, ?)
                ON CONFLICT (vod_id) DO NOTHING RETURNING vod_id`).get(change.vodId, change.audience, change.at)
            : await db.prepare(`INSERT INTO recording_audience (vod_id, audience, changed_at) VALUES (?, ?, ?)
                ON CONFLICT (vod_id) DO UPDATE SET audience = excluded.audience, changed_at = excluded.changed_at, updated_at = ov_now()
                WHERE recording_audience.changed_at <= excluded.changed_at RETURNING vod_id`).get(change.vodId, change.audience, change.at);
        if (!kept) return change.seed ? 'pictures:known' : 'pictures:stale';
        const n = await follow(db, await picturesOf(db, change.vodId), change.audience);
        return `pictures:${n}`;
    });
}

/**
 * Whether a new AI paste with this origin and metadata (a JSON string) belongs to a recording known not to be public
 * (link-only, people-only, private or deleted). Takes the recording's lock, so call it in the create tx: such a paste
 * gets a secret slug, as every unlisted or private paste does, not the guessable one a service named.
 */
async function hidden(db, origin, metadata) {
    const vodId = origin === 'ai' ? vodOf({ metadata }) : null;
    if (!vodId) return false;
    await lockRecording(db, vodId);
    const rec = await db.prepare('SELECT audience FROM recording_audience WHERE vod_id = ?').get(vodId);
    return !!rec && rec.audience !== 'public';
}

/** A new AI paste (picture or note) of a recording already known to be private (or gone) starts that way. Runs in the create tx. */
async function followNew(db, row) {
    const vodId = row && row.origin === 'ai' ? vodOf(row) : null;
    if (!vodId) return row;
    await lockRecording(db, vodId);
    const rec = await db.prepare('SELECT audience FROM recording_audience WHERE vod_id = ?').get(vodId);
    if (!rec) return row;
    await follow(db, [await db.prepare('SELECT * FROM pastes WHERE id = ? FOR UPDATE').get(row.id)], rec.audience);
    return await store.getById(db, row.id) || row;
}

module.exports = { TYPES, changeOf, apply, follow, picturesOf, hidden, followNew, vodOf };
