'use strict';

/**
 * Paste store — pure database functions over Community's own tables (server/db.js).
 *
 * No HTTP, no identity resolution, no policy: every function takes the database handle first
 * and does exactly the SQL its name says (parameterized, always). Who may call what, rate
 * limits and response shaping live in service.js.
 *
 * Deleted pastes are soft-deleted (deleted_at set, content scrubbed) so their slug and legacy id
 * stay reserved and a re-import can never bring them back; every read below skips them.
 */
const crypto = require('crypto');
const { newPublicId, publicIdOfRef, canonicalSlug } = require('./url');
const preview = require('./preview');
const alike = require('./alike');

// ── Slugs (the same adjective-noun-number style OpenVibe.Media has always minted) ──
const SLUG_ADJECTIVES = [
    'amber', 'blue', 'bold', 'brave', 'bright', 'calm', 'clean', 'clever',
    'cold', 'cool', 'coral', 'crisp', 'dark', 'dawn', 'deep', 'dry',
    'dusk', 'dusty', 'fair', 'fast', 'fierce', 'fine', 'foggy', 'free',
    'fresh', 'frost', 'glad', 'gold', 'grand', 'gray', 'green', 'grim',
    'hazy', 'heavy', 'hidden', 'hollow', 'honey', 'hot', 'icy', 'iron',
    'jade', 'keen', 'kind', 'late', 'lazy', 'light', 'lime', 'lit',
    'lone', 'lost', 'loud', 'lucky', 'lush', 'mild', 'misty', 'mossy',
    'muddy', 'neon', 'new', 'noble', 'odd', 'old', 'opal', 'open',
    'pale', 'pink', 'plain', 'plum', 'prime', 'proud', 'pure', 'quick',
    'quiet', 'rare', 'raw', 'red', 'rich', 'rocky', 'rosy', 'rough',
    'ruby', 'rusty', 'safe', 'sage', 'sandy', 'sharp', 'shy', 'silver',
    'slim', 'slow', 'smoky', 'snowy', 'soft', 'sour', 'steep', 'still',
    'stone', 'sunny', 'sweet', 'swift', 'tall', 'tame', 'teal', 'thin',
    'tidy', 'tiny', 'torn', 'vast', 'vivid', 'warm', 'wavy', 'west',
    'wet', 'white', 'wide', 'wild', 'windy', 'wise', 'worn', 'young',
];
const SLUG_NOUNS = [
    'acorn', 'arch', 'arrow', 'aspen', 'badger', 'basil', 'bay', 'bear',
    'birch', 'blade', 'bloom', 'bolt', 'brook', 'brush', 'cairn', 'cave',
    'cedar', 'cliff', 'cloud', 'clover', 'coast', 'coral', 'crane', 'creek',
    'crow', 'dale', 'deer', 'delta', 'dew', 'dock', 'dove', 'drift',
    'drum', 'dune', 'eagle', 'echo', 'edge', 'elm', 'ember', 'fawn',
    'fern', 'field', 'finch', 'flame', 'flare', 'flint', 'fog', 'ford',
    'forge', 'fox', 'frost', 'gale', 'gate', 'gem', 'glen', 'goat',
    'grove', 'gull', 'hawk', 'haze', 'heath', 'hedge', 'heron', 'hill',
    'holly', 'horse', 'hound', 'isle', 'ivy', 'jade', 'jay', 'kelp',
    'lake', 'lark', 'leaf', 'ledge', 'lily', 'lion', 'lodge', 'lynx',
    'maple', 'marsh', 'mesa', 'mill', 'mint', 'mist', 'moon', 'moss',
    'moth', 'mule', 'nest', 'oak', 'orca', 'otter', 'owl', 'palm',
    'path', 'peak', 'pearl', 'petal', 'pike', 'pine', 'plum', 'pond',
    'quail', 'rain', 'raven', 'reed', 'reef', 'ridge', 'river', 'robin',
    'root', 'rose', 'sage', 'seal', 'shade', 'shell', 'shore', 'slate',
    'snail', 'spark', 'stone', 'storm', 'stork', 'thorn', 'tide', 'trail',
    'trout', 'tulip', 'vale', 'vine', 'viper', 'wave', 'wren', 'wolf',
];

const SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SECRET_CHARS = 16;     // 62^16 ≈ 2^95, on top of the words

/**
 * A free slug. Deleted pastes keep theirs, so an old link never points somewhere new.
 *
 * Public pastes get a short adj-noun-NN slug (listed anyway, so nothing to guess). An unlisted or
 * private paste's slug is the only thing keeping it unlisted, so `secret` adds 16 random base62
 * characters (adj-noun-XXXXXXXXXXXXXXXX): the ~1.5M word/number slugs could be walked, these
 * cannot. Existing slugs never change.
 */
// A slug is never given to a second paste, while its paste exists (soft-deleted ones included) or after an account
// erasure deleted it (retired_paste_slugs keeps only a SHA-256 of it, migration 0014): a link someone kept never opens
// another person's paste, and a re-import never brings an erased one back (AGT-4).
const slugHash = (slug) => crypto.createHash('sha256').update(String(slug)).digest('hex');
async function slugTaken(db, slug) {
    return !!(await db.prepare('SELECT 1 FROM pastes WHERE slug = ? UNION ALL SELECT 1 FROM retired_paste_slugs WHERE slug_hash = ? LIMIT 1')
        .get(String(slug), slugHash(slug)));
}
/** Retire an erased paste's slug before its row is deleted. */
async function retireSlug(db, slug) {
    await db.prepare('INSERT INTO retired_paste_slugs (slug_hash) VALUES (?) ON CONFLICT (slug_hash) DO NOTHING').run(slugHash(slug));
}

async function generateSlug(db, { secret = false } = {}) {
    const taken = { get: (slug) => slugTaken(db, slug) };
    const words = () => `${SLUG_ADJECTIVES[crypto.randomInt(SLUG_ADJECTIVES.length)]}-${SLUG_NOUNS[crypto.randomInt(SLUG_NOUNS.length)]}`;
    if (secret) {
        for (let i = 0; i < 10; i++) {
            let tail = '';
            for (let j = 0; j < SECRET_CHARS; j++) tail += SECRET_ALPHABET[crypto.randomInt(SECRET_ALPHABET.length)];
            const slug = `${words()}-${tail}`;
            if (!await taken.get(slug)) return slug;
        }
        throw new Error('Could not generate a unique paste slug');
    }
    for (let i = 0; i < 10; i++) {
        const slug = `${SLUG_ADJECTIVES[crypto.randomInt(SLUG_ADJECTIVES.length)]}-${SLUG_NOUNS[crypto.randomInt(SLUG_NOUNS.length)]}-${crypto.randomInt(10, 100)}`;
        if (!await taken.get(slug)) return slug;
    }
    // ~180k combinations; if ten draws all collide, widen the number rather than fail.
    for (let i = 0; i < 10; i++) {
        const slug = `${SLUG_ADJECTIVES[crypto.randomInt(SLUG_ADJECTIVES.length)]}-${SLUG_NOUNS[crypto.randomInt(SLUG_NOUNS.length)]}-${crypto.randomInt(100, 10000)}`;
        if (!await taken.get(slug)) return slug;
    }
    throw new Error('Could not generate a unique paste slug');
}

function sanitizeTitle(title) {
    return String(title == null ? '' : title).trim().slice(0, 200) || 'Untitled';
}

/** Media's language sniffing, unchanged: an explicit hint wins unless it is 'auto'. */
function detectLanguage(content, hint) {
    if (hint && hint !== 'auto') return String(hint).slice(0, 32);
    const first = String(content || '').slice(0, 500);
    if (/^<(!DOCTYPE|html|div|span|head|body)/im.test(first)) return 'html';
    if (/^(import |from |const |let |var |function |=>|class )/m.test(first)) return 'javascript';
    if (/^(def |class |import |from |print\(|if __name__)/m.test(first)) return 'python';
    if (/^(package |func |import \(|fmt\.)/m.test(first)) return 'go';
    if (/^\{[\s\n]*"/.test(first)) return 'json';
    if (/^---\n|^[a-z_]+:\s/m.test(first)) return 'yaml';
    if (/^#!\/(bin|usr)/m.test(first)) return 'bash';
    if (/```|^#{1,6} |^\* |\*\*|^\[.*\]\(.*\)/m.test(first)) return 'markdown';
    if (/^(SELECT|INSERT|CREATE|ALTER|DROP|UPDATE|DELETE)\s/im.test(first)) return 'sql';
    if (/^<\?php/m.test(first)) return 'php';
    if (/^(use |fn |let mut |pub |impl |struct )/m.test(first)) return 'rust';
    return 'text';
}

const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

// ── Pastes ───────────────────────────────────────────────────

/** One random id, stored once; two readers racing fill the first assignment and the other re-reads it. */
async function ensurePublicId(db, row) {
    if (!row || row.public_id) return row;
    const id = newPublicId();
    const info = await db.prepare('UPDATE pastes SET public_id = ? WHERE id = ? AND public_id IS NULL').run(id, row.id);
    if (info.changes) return { ...row, public_id: id };
    return await db.prepare('SELECT * FROM pastes WHERE id = ?').get(row.id) || row;
}

async function getBySlug(db, slug) {
    return await ensurePublicId(db, await db.prepare('SELECT * FROM pastes WHERE slug = ? AND deleted_at IS NULL').get(String(slug)) || null);
}

async function getById(db, id) {
    return await ensurePublicId(db, await db.prepare('SELECT * FROM pastes WHERE id = ? AND deleted_at IS NULL').get(id) || null);
}

async function getByPublicId(db, id) {
    if (!publicIdOfRef(id)) return null;
    return await ensurePublicId(db, await db.prepare('SELECT * FROM pastes WHERE public_id = ? AND deleted_at IS NULL').get(String(id)) || null);
}

/**
 * The canonical /p/ segment for a reference, without loading the service's access rules: a row page
 * redirect can happen before a view is counted. An old public slug resolves to the new title+id form;
 * a link/private or burn paste keeps its secret slug, so its canonical is the reference itself.
 */
async function canonicalForRef(db, ref) {
    const raw = String(ref == null ? '' : ref);
    let row = await db.prepare('SELECT id, slug, public_id, visibility, burn_after_read, title, content FROM pastes WHERE slug = ? AND deleted_at IS NULL').get(raw);
    if (!row) {
        const id = publicIdOfRef(raw);
        if (!id) return null;
        row = await db.prepare('SELECT id, slug, public_id, visibility, burn_after_read, title, content FROM pastes WHERE public_id = ? AND deleted_at IS NULL').get(id);
        // The id is a public address only for a public, non-burn paste; a secret paste's slug is the key and
        // the id must not turn into a second, weaker one.
        if (row && (row.visibility !== 'public' || Number(row.burn_after_read))) return null;
    }
    if (!row) return null;
    if (!row.public_id) row = await ensurePublicId(db, row);
    return canonicalSlug(row);
}

/**
 * Of these slugs, the ones whose paste everyone may see right now: live, public, not burn-after-read, not 18+, not
 * locked, not held by the unsafe-image review. Read from the rows themselves, never from a copy elsewhere: Search
 * learns of a change of audience a moment later (sharing.js), and until then a hit still names a paste that is no
 * longer public, whose slug is then its key (canonicalForRef).
 */
async function publicNow(db, slugs) {
    const list = [...new Set((slugs || []).map((x) => String(x == null ? '' : x)).filter(Boolean))].slice(0, 100);
    if (!list.length) return new Set();
    const rows = await db.prepare(`SELECT slug, visibility, burn_after_read, is_nsfw, locked, review_status, review_category FROM pastes
            WHERE slug IN (${list.map(() => '?').join(',')}) AND deleted_at IS NULL`).all(...list);
    const { reviewHidden } = require('./review');
    return new Set((rows || []).filter((r) => r.visibility === 'public' && !Number(r.burn_after_read) && !Number(r.is_nsfw)
        && !Number(r.locked) && !reviewHidden(r)).map((r) => String(r.slug)));
}

const INSERT_COLUMNS = ['slug', 'public_id', 'owner_subject', 'origin', 'type', 'title', 'content', 'language', 'visibility',
    'screenshot_url', 'media_ref', 'stream_ref', 'metadata', 'content_hash', 'source_hash', 'burn_after_read', 'forked_from', 'pinned', 'is_nsfw',
    'ai_summary', 'ai_tags', 'ai_analyzed_at', 'locked', 'lock_kind', 'envelope', 'title_shown', 'thread_id', 'preview_data', 'alike_key'];

// Shared thread ids (common.thread-reference@1, plan-connected-content-1219): a paste is a thread
// (kind 'paste'), minted once on creation; a fork gets its own. 26 Crockford-base32 chars after the prefix.
const THREAD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const mintThreadId = () => `thr_${Array.from(crypto.randomBytes(26), (b) => THREAD_ALPHABET[b & 31]).join('')}`;
async function uniqueThreadId(db) {
    for (;;) {
        const id = mintThreadId();
        if (!(await db.prepare('SELECT 1 AS found FROM pastes WHERE thread_id = ?').get(id))) return id;
    }
}

/** Insert a new paste (fields already validated); returns the stored row. */
async function insertPaste(db, fields) {
    // Every paste gets its public id once, even a secret one: the column is what a later public title+id
    // address is built from, and it never changes.
    const values = { ...fields, public_id: fields.public_id || newPublicId(), thread_id: await uniqueThreadId(db) };
    const initialPreview = preview.build(values);
    values.preview_data = initialPreview ? JSON.stringify(initialPreview) : null;
    values.alike_key = alike.keyOf(values);   // near-identical pastes stand as one card in the lists (./alike.js)
    const cols = INSERT_COLUMNS.filter((c) => values[c] !== undefined);
    return await db.tx(async () => {
        const info = await db.prepare(`INSERT INTO pastes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`)
            .run(...cols.map((c) => values[c]));
        const row = await getById(db, info.lastInsertRowid);
        await require('../events').pasteCreated(row);   // community.paste.created, in this transaction
        return row;
    });
}

const findOwnedHash = (db, owner, hash) => db.prepare(`SELECT * FROM pastes WHERE owner_subject = ? AND (content_hash = ? OR source_hash = ?)
    AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`).get(owner, hash, hash);

/**
 * Apply an edit. `patch` may hold title/content/language/visibility/is_nsfw/pinned. A change to
 * title, content or language bumps the revision and appends a paste_versions row; the first
 * edit also snapshots the original as revision 1, so the history is complete without storing a
 * copy of every paste that is never edited.
 */
async function updatePaste(db, id, patch, editedBy = null) {
    return await db.tx(async () => {
        const cur = await getById(db, id);
        if (!cur) return null;
        const sets = [];
        const params = [];
        for (const k of ['title', 'content', 'content_hash', 'language', 'visibility', 'is_nsfw', 'pinned']) {
            if (patch[k] === undefined) continue;
            sets.push(`${k} = ?`);
            params.push(patch[k]);
        }
        if (['title', 'content', 'language', 'visibility'].some((k) => patch[k] !== undefined)) {
            sets.push('preview_data = ?');
            const nextPreview = preview.build({ ...cur, ...patch });
            params.push(nextPreview ? JSON.stringify(nextPreview) : null);
        }
        if (patch.title !== undefined || patch.content !== undefined) { sets.push('alike_key = ?'); params.push(alike.keyOf({ ...cur, ...patch })); }
        const textChanged = ['title', 'content', 'language'].some((k) => patch[k] !== undefined && patch[k] !== cur[k]);
        if (textChanged) {
            const hasCur = await db.prepare('SELECT 1 FROM paste_versions WHERE paste_id = ? AND revision = ?').get(id, cur.revision);
            if (!hasCur) {
                await db.prepare('INSERT INTO paste_versions (paste_id, revision, title, content, language, edited_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
                    .run(id, cur.revision, cur.title, cur.content, cur.language, cur.owner_subject, cur.updated_at || cur.created_at);
            }
            sets.push('revision = revision + 1');
        }
        sets.push('updated_at = ov_now()');
        await db.prepare(`UPDATE pastes SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
        const next = await getById(db, id);
        if (patch.visibility !== undefined || patch.is_nsfw !== undefined) await require('../comments/forum-links').hidePasteThread(db, next.slug, next.visibility === 'public' && !next.burn_after_read && !Number(next.is_nsfw));
        if (textChanged) {
            await db.prepare('INSERT INTO paste_versions (paste_id, revision, title, content, language, edited_by) VALUES (?, ?, ?, ?, ?, ?)')
                .run(id, next.revision, next.title, next.content, next.language, editedBy);
        }
        const changed = ['title', 'content', 'language', 'visibility', 'is_nsfw', 'pinned'].filter((k) => patch[k] !== undefined && patch[k] !== cur[k]);
        if (changed.length) await require('../events').pasteUpdated(next, changed);
        return next;
    });
}

async function listVersions(db, pasteId) {
    return await db.prepare('SELECT revision, title, content, language, edited_by, created_at FROM paste_versions WHERE paste_id = ? ORDER BY revision ASC').all(pasteId);
}

/**
 * The owner's delete (2026-11-12): hidden everywhere at once, its words and picture kept until purgeAfter so the owner
 * can undo it (./undo.js clears it after). The thread under it is hidden and community.paste.deleted goes out now
 * (internal unless the paste was public: Undo brings it back with the same slug and audience).
 */
async function hideForUndo(db, id, purgeAfter) {
    return await db.tx(async () => {
        const cur = await getById(db, id);
        // RETURNING: the audience as the delete found it (a visibility change that landed after the read above counts).
        const gone = await db.prepare(`UPDATE pastes SET deleted_at = ov_now(), purge_after = ?, updated_at = ov_now() WHERE id = ? AND deleted_at IS NULL
                       RETURNING slug, visibility, burn_after_read`).get(purgeAfter, id);
        if (gone && cur) await require('../comments/forum-links').hidePasteThread(db, cur.slug, false);
        if (gone && cur) await require('../events').pasteDeleted(gone);   // community.paste.deleted, internal unless it was public
        return gone ? 1 : 0;
    });
}

/** A paste deleted by its owner, still inside its undo window: the row (deleted_at set), or null. */
async function getUndoable(db, slug, now) {
    return await db.prepare(`SELECT * FROM pastes WHERE slug = ? AND deleted_at IS NOT NULL AND purge_after IS NOT NULL AND purge_after > ?`).get(String(slug), now) || null;
}

const AUDIENCE_VISIBILITY = { public: 'public', link: 'unlisted', people: 'private', private: 'private' };

/**
 * Undo: the paste is back as it was. The share row is the authority on its audience, and a change made in the share
 * sheet while the paste was deleted could not reach pastes.visibility (sharing.js skips a deleted row), so it is
 * applied now, as sharing.js's onAudienceChange would have. Its Pastes board thread comes back only if the paste is then public (as updatePaste decides).
 * A picture the unsafe-image review still hides (or has not finished) is the exception: its share row may say public
 * only because the review could not close it (closeShares failed), so Undo keeps the paste private and closes that row
 * as the review would have; an error there fails the Undo rather than publishing the picture.
 */
async function unhide(db, id) {
    const review = require('./review');
    return await db.tx(async () => {
        const n = (await db.prepare(`UPDATE pastes SET deleted_at = NULL, purge_after = NULL, updated_at = ov_now() WHERE id = ? AND deleted_at IS NOT NULL AND purge_after IS NOT NULL`).run(id)).changes;
        let back = n ? await getById(db, id) : null;
        const share = back ? await db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(back.slug) : null;
        const held = review.reviewHidden(back);
        const wanted = share && AUDIENCE_VISIBILITY[share.audience];
        if (held && share && share.audience !== 'private') {
            // Pending keeps its people for a clearing retry (as the review's failure path does); hidden or quarantined loses them.
            await (back.review_status === 'pending' ? review.closeAudience : review.closeShares)(db, back);
        } else if (!held && wanted && wanted !== back.visibility) {
            await db.prepare('UPDATE pastes SET visibility = ?, hand_audience = ? WHERE id = ?').run(wanted, share.audience, id);
            back = await getById(db, id);
        }
        if (back) await require('../comments/forum-links').hidePasteThread(db, back.slug, back.visibility === 'public' && !back.burn_after_read && !Number(back.is_nsfw) && !held);
        return back;
    });
}

/** Soft delete: the row stays (its slug stays reserved), its content and image link do not. */
async function softDelete(db, id) {
    return await db.tx(async () => {
        const cur = await getById(db, id);
        const gone = await db.prepare(`UPDATE pastes SET deleted_at = ov_now(), content = NULL, screenshot_url = NULL, metadata = NULL, alike_key = '',
                       ai_summary = NULL, ai_tags = NULL, updated_at = ov_now() WHERE id = ? AND deleted_at IS NULL
                       RETURNING slug, visibility, burn_after_read`).get(id);
        if (gone && cur) await require('../comments/forum-links').hidePasteThread(db, cur.slug, false);
        if (gone && cur) await require('../events').pasteDeleted(gone);   // community.paste.deleted, internal unless it was public
        return gone ? 1 : 0;
    });
}

/**
 * List pastes.
 *   opts.ownerSubject     only this owner's pastes
 *   opts.includeHidden    also unlisted, private and burn-after-read (only ever set for the owner or staff)
 *   opts.type             'paste' | 'screenshot'
 *   opts.search           substring of title or content
 *   opts.origin           'user' | 'ai' (default: all)
 *   opts.needsAi          pastes without an AI summary, any visibility (staff work queue)
 *   opts.sort             'oldest' | 'top' (views, a like worth five) | newest (default)
 *   opts.since            created at or after this 'YYYY-MM-DD HH:MM:SS' (UTC) moment
 *   opts.pinnedFirst      pinned pastes lead the list (default true); feeds that merge this list
 *                         with others by date or score turn it off so the order is the sort alone
 *   opts.before           { pinned, createdAt, id }: only what comes AFTER that row in the newest-first order (the
 *                         last paste of a page already read), whatever was added or removed since; with the same
 *                         pinnedFirst as that read
 * Returns { rows, total }.
 */
async function listPastes(db, opts = {}) {
    const where = ['deleted_at IS NULL'];
    const params = [];
    // The AI work queue spans visibility (Media's rule) and takes rows nothing has annotated yet.
    if (opts.needsAi) where.push("COALESCE(ai_summary, '') = '' AND ai_analyzed_at IS NULL");
    // Burn-after-read pastes are link-only: listing them (with a content preview, or as a search
    // hit) would give their content away without the read that burns them.
    else if (!opts.includeHidden) where.push("visibility = 'public' AND burn_after_read = 0");
    if (opts.origin === 'user' || opts.origin === 'ai' || opts.origin === 'imported') { where.push('origin = ?'); params.push(opts.origin); }
    // 'people': everything but AI pastes (what people wrote or imported), the shelves' default since AI moment pastes
    // outnumbered them three to one (2026-10-22: 890 AI, 307 by people).
    else if (opts.origin === 'people') where.push("origin <> 'ai'");
    if (opts.ownerSubject !== undefined) { where.push('owner_subject = ?'); params.push(opts.ownerSubject); }
    // One Live stream's pastes (service.list ?stream_id=): stream_ref as written, JSON with a fixed key order.
    if (opts.streamRef) { where.push('stream_ref = ?'); params.push(opts.streamRef); }
    if (opts.type === 'paste' || opts.type === 'screenshot') { where.push('type = ?'); params.push(opts.type); }
    if (opts.search) {
        const q = `%${likeEscape(opts.search)}%`;
        where.push("(title ILIKE ? ESCAPE '\\' OR content ILIKE ? ESCAPE '\\')");
        params.push(q, q);
    }
    // datetime() on both sides: imported rows may carry ISO text, which must compare by time.
    if (opts.since) { where.push('datetime(created_at) >= datetime(?)'); params.push(opts.since); }
    // After the row of a page already read, in ORDER BY's own terms (the raw text of created_at, then id): a list read
    // in pieces never repeats a paste when newer ones arrive between the pieces.
    if (opts.before) {
        const b = opts.before;
        if (opts.pinnedFirst === false) { where.push('(created_at < ? OR (created_at = ? AND id < ?))'); params.push(b.createdAt, b.createdAt, b.id); }
        else {
            where.push('(pinned < ? OR (pinned = ? AND (created_at < ? OR (created_at = ? AND id < ?))))');
            params.push(b.pinned ? 1 : 0, b.pinned ? 1 : 0, b.createdAt, b.createdAt, b.id);
        }
    }
    const dir = opts.sort === 'oldest' ? 'ASC' : 'DESC';
    const pinned = opts.pinnedFirst === false ? '' : 'pinned DESC, ';
    const order = opts.sort === 'top'
        ? `${pinned}(views + 5 * likes) DESC, created_at DESC, id DESC`
        : `${pinned}created_at ${dir}, id ${dir}`;
    const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 50, 1), 500);
    const offset = Math.max(parseInt(opts.offset, 10) || 0, 0);
    const clause = where.join(' AND ');
    const rows = await db.prepare(`SELECT * FROM pastes WHERE ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`)
        .all(...params, limit, offset);
    const { total } = await db.prepare(`SELECT COUNT(*) AS total FROM pastes WHERE ${clause}`).get(...params);
    return { rows, total };
}

/** Listed pastes (public, not burn, not AI) by their last change, newest first (index pastes_updated_at). */
async function recentlyChanged(db, { limit = 50, offset = 0 } = {}) {
    return await db.prepare(`SELECT * FROM pastes WHERE deleted_at IS NULL AND visibility = 'public' AND burn_after_read = 0 AND origin <> 'ai'
                             ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(limit, offset);
}

/** Pastes created by a subject since `sinceSql` (a datetime modifier, e.g. '-1 day'). */
async function countOwnerSince(db, subject, sinceSql) {
    return (await db.prepare("SELECT COUNT(*) AS c FROM pastes WHERE owner_subject = ? AND created_at > datetime('now', ?)").get(subject, sinceSql)).c;
}

/** ms timestamp of the subject's newest paste (deleted ones count: deleting doesn't reset a cooldown). */
async function lastPasteTime(db, subject) {
    const row = await db.prepare('SELECT created_at FROM pastes WHERE owner_subject = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(subject);
    return row ? Date.parse(String(row.created_at).replace(' ', 'T') + 'Z') : 0;
}

async function hasLiked(db, pasteId, subject) {
    return !!await db.prepare('SELECT 1 FROM paste_likes WHERE paste_id = ? AND subject_id = ?').get(pasteId, subject);
}

/** Toggle a like; the counter is recounted from the rows (as Media did). → { liked, likes } */
async function toggleLike(db, pasteId, subject) {
    return await db.tx(async () => {
        const already = await hasLiked(db, pasteId, subject);
        if (already) await db.prepare('DELETE FROM paste_likes WHERE paste_id = ? AND subject_id = ?').run(pasteId, subject);
        else await db.prepare('INSERT INTO paste_likes (paste_id, subject_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(pasteId, subject);
        await db.prepare('UPDATE pastes SET likes = (SELECT COUNT(*) FROM paste_likes WHERE paste_id = ?) WHERE id = ?').run(pasteId, pasteId);
        return { liked: !already, likes: (await db.prepare('SELECT likes FROM pastes WHERE id = ?').get(pasteId)).likes };
    });
}

async function incrementCopies(db, pasteId) {
    await db.prepare('UPDATE pastes SET copies = copies + 1 WHERE id = ?').run(pasteId);
    return (await db.prepare('SELECT copies FROM pastes WHERE id = ?').get(pasteId)).copies;
}

/** Burn-after-read pastes keep a literal every-read counter. Returns the new count. */
async function bumpViews(db, pasteId) {
    // One statement: two reads at once never both see the first count.
    return Number((await db.prepare('UPDATE pastes SET views = views + 1 WHERE id = ? RETURNING views').get(pasteId)).views);
}

/**
 * One read of a burn-after-read paste, in one statement: counts it and, when it is the first read and `hash` is given,
 * holds the picture for that reader. Two reads at once never both see the first count, and the later one always sees
 * the hold the first one made (it is not read from a row fetched before). → { views, burn_hold, burn_hold_at }, or
 * null when the paste is already gone.
 */
async function readBurn(db, pasteId, hash, atMs) {
    const r = await db.prepare(`UPDATE pastes SET views = views + 1,
            burn_hold = CASE WHEN views = 0 AND burn_hold IS NULL THEN ? ELSE burn_hold END,
            burn_hold_at = CASE WHEN views = 0 AND burn_hold IS NULL THEN ? ELSE burn_hold_at END
        WHERE id = ? AND deleted_at IS NULL RETURNING views, burn_hold, burn_hold_at`).get(hash || null, hash ? atMs : null, pasteId);
    return r ? { views: Number(r.views), burn_hold: r.burn_hold || null, burn_hold_at: r.burn_hold_at == null ? null : Number(r.burn_hold_at) } : null;
}

/** Takes the held picture once: true for exactly one caller, and only while the hold is younger than `sinceMs`. */
async function takeBurnRead(db, pasteId, hash, sinceMs, visibility) {
    const r = await db.prepare(`UPDATE pastes SET burn_hold = NULL WHERE id = ? AND burn_hold = ? AND burn_hold_at >= ? AND deleted_at IS NULL
                                AND burn_after_read = 1 AND visibility = ? RETURNING id`).get(pasteId, hash, sinceMs, visibility);
    return !!r;
}

/** A burning screenshot removed by its one read (its page then says "already read", not "not found"). */
async function burnedScreenshot(db, slug) {
    return !!await db.prepare("SELECT 1 FROM pastes WHERE slug = ? AND deleted_at IS NOT NULL AND type = 'screenshot' AND burn_after_read = 1 AND views > 0").get(String(slug));
}

/**
 * Visit-based view counting (Media's rules): a visitor's first visit counts as a view and a
 * unique view; later visits count again only after `cooldownSec`. → { counted, unique, views, unique_views }
 */
async function recordVisit(db, pasteId, visitor, cooldownSec) {
    return await db.tx(async () => {
        const row = await db.prepare('SELECT last_at FROM paste_visits WHERE paste_id = ? AND visitor = ?').get(pasteId, visitor);
        let counted = false, unique = false;
        if (!row) {
            await db.prepare('INSERT INTO paste_visits (paste_id, visitor) VALUES (?, ?)').run(pasteId, visitor);
            await db.prepare('UPDATE pastes SET views = views + 1, unique_views = unique_views + 1 WHERE id = ?').run(pasteId);
            counted = true; unique = true;
        } else {
            const lastMs = Date.parse(String(row.last_at).replace(' ', 'T') + 'Z');
            if (!(cooldownSec > 0 && Date.now() - lastMs < cooldownSec * 1000)) {
                await db.prepare('UPDATE paste_visits SET last_at = ov_now(), visits = visits + 1 WHERE paste_id = ? AND visitor = ?').run(pasteId, visitor);
                await db.prepare('UPDATE pastes SET views = views + 1 WHERE id = ?').run(pasteId);
                counted = true;
            }
        }
        const c = await db.prepare('SELECT views, unique_views FROM pastes WHERE id = ?').get(pasteId);
        return { counted, unique, views: c.views, unique_views: c.unique_views };
    });
}

async function pruneVisits(db, days = 30) {
    return (await db.prepare("DELETE FROM paste_visits WHERE last_at < datetime('now', ?)").run(`-${days} days`)).changes;
}

async function setAi(db, pasteId, summary, tags, bestLines) {
    const row = await getById(db, pasteId);
    const suggested = Array.isArray(bestLines) ? preview.build(row, bestLines) : null;
    const nextPreview = suggested ? JSON.stringify(suggested) : row.preview_data;
    await db.prepare('UPDATE pastes SET ai_summary = ?, ai_tags = ?, ai_analyzed_at = ov_now(), preview_data = ? WHERE id = ?').run(summary, tags, nextPreview, pasteId);
    return await getById(db, pasteId);
}

async function setScreenshot(db, pasteId, url, mediaRef) {
    await db.prepare('UPDATE pastes SET screenshot_url = ?, media_ref = ?, updated_at = ov_now() WHERE id = ?').run(url, mediaRef, pasteId);
    return await getById(db, pasteId);
}

async function setVisibility(db, pasteId, visibility) {
    return await db.tx(async () => {
        const cur = await getById(db, pasteId);
        const r = await db.prepare('UPDATE pastes SET visibility = ?, updated_at = ov_now() WHERE id = ? AND deleted_at IS NULL').run(visibility, pasteId);
        if (r.changes && cur) await require('../comments/forum-links').hidePasteThread(db, cur.slug, visibility === 'public' && !cur.burn_after_read && !Number(cur.is_nsfw));
        if (r.changes && cur && cur.visibility !== visibility) await require('../events').pasteUpdated(await getById(db, pasteId), ['visibility']);
        return r.changes;
    });
}

/** Media's admin stats shape. */
async function stats(db) {
    const r = await db.prepare(`
        SELECT COUNT(*) AS total,
               COUNT(*) FILTER (WHERE type = 'paste') AS "textPastes",
               COUNT(*) FILTER (WHERE type = 'screenshot') AS screenshots,
               COUNT(*) FILTER (WHERE forked_from IS NOT NULL) AS forks,
               COALESCE(SUM(views), 0)::bigint AS "totalViews",
               COALESCE(SUM(copies), 0)::bigint AS "totalCopies",
               COALESCE(SUM(likes), 0)::bigint AS "totalLikes"
        FROM pastes WHERE deleted_at IS NULL`).get() || {};
    return {
        total: r.total || 0, textPastes: r.textPastes || 0, screenshots: r.screenshots || 0, forks: r.forks || 0,
        totalViews: r.totalViews || 0, totalCopies: r.totalCopies || 0, totalLikes: r.totalLikes || 0,
    };
}

/**
 * Pastes made per UTC day over the last `days` days (deleted ones left out, as in stats()), for "over time" charts:
 * { metric, days, points: [{ day, value }], total, before (made before the window), prev_total (the window before) }.
 */
async function statSeries(db, days) {
    const now = Date.now();
    const dayOf = (i) => new Date(now - i * 86400000).toISOString().slice(0, 10);
    const since = dayOf(days - 1);
    const rows = await db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM pastes
                                   WHERE deleted_at IS NULL AND created_at >= ? GROUP BY day`).all(since);
    const byDay = new Map(rows.map((r) => [r.day, Number(r.n) || 0]));
    const points = [];
    for (let i = days - 1; i >= 0; i--) points.push({ day: dayOf(i), value: byDay.get(dayOf(i)) || 0 });
    const count = async (sql, ...params) => Number((await db.prepare(sql).get(...params)).n) || 0;
    return {
        metric: 'pastes', days, points, total: points.reduce((n, p) => n + p.value, 0),
        before: await count('SELECT COUNT(*) AS n FROM pastes WHERE deleted_at IS NULL AND created_at < ?', since),
        prev_total: await count('SELECT COUNT(*) AS n FROM pastes WHERE deleted_at IS NULL AND created_at >= ? AND created_at < ?', dayOf(2 * days - 1), since),
    };
}

async function listForks(db, limit, offset) {
    const forks = await db.prepare(`SELECT id, slug, owner_subject, type, title, forked_from, visibility, views, copies, likes, created_at
                              FROM pastes WHERE forked_from IS NOT NULL AND deleted_at IS NULL
                              ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(limit, offset);
    const total = (await db.prepare('SELECT COUNT(*) AS c FROM pastes WHERE forked_from IS NOT NULL AND deleted_at IS NULL').get()).c;
    return { forks, total };
}

async function deleteAllForks(db) {
    return await db.tx(async () => {
        const ids = (await db.prepare('SELECT id FROM pastes WHERE forked_from IS NOT NULL AND deleted_at IS NULL').all()).map((r) => r.id);
        for (const id of ids) await softDelete(db, id);
        return ids.length;
    });
}

// ── Subject projection (display cache — never authority) ─────

async function getProjections(db, subjectIds) {
    const out = new Map();
    const ids = [...new Set((subjectIds || []).filter(Boolean))];
    const stmt = db.prepare('SELECT * FROM subject_projection WHERE subject_id = ?');
    for (const id of ids) { const r = await stmt.get(id); if (r) out.set(id, r); }
    return out;
}

/** Upsert what we were told about a subject. Fields left undefined keep their stored value. */
async function upsertProjection(db, p) {
    if (!p || !p.subject_id) return;
    await db.prepare(`INSERT INTO subject_projection (subject_id, username, display_name, avatar_url, profile_color, is_test, refreshed_at)
                VALUES (@subject_id, @username, @display_name, @avatar_url, @profile_color, @is_test, ov_now())
                ON CONFLICT(subject_id) DO UPDATE SET
                    username = COALESCE(excluded.username, subject_projection.username),
                    display_name = COALESCE(excluded.display_name, subject_projection.display_name),
                    avatar_url = COALESCE(excluded.avatar_url, subject_projection.avatar_url),
                    profile_color = COALESCE(excluded.profile_color, subject_projection.profile_color),
                    is_test = GREATEST(subject_projection.is_test, excluded.is_test),
                    refreshed_at = ov_now()`)
        .run({
            subject_id: p.subject_id, username: p.username ?? null, display_name: p.display_name ?? null,
            avatar_url: p.avatar_url ?? null, profile_color: p.profile_color ?? null,
            is_test: p.is_test ? 1 : 0,
        });
}

/** Subjects whose cached username matches (case-insensitive), most recently refreshed first. */
async function subjectsByUsername(db, username) {
    return (await db.prepare('SELECT subject_id FROM subject_projection WHERE lower(username) = lower(?) ORDER BY refreshed_at DESC')
        .all(String(username))).map((r) => r.subject_id);
}

// ── Legacy id map ────────────────────────────────────────────

async function mapGet(db, system, type, id) {
    return await db.prepare('SELECT target_type, target_id FROM legacy_id_map WHERE source_system = ? AND source_type = ? AND source_id = ?')
        .get(String(system), String(type), String(id)) || null;
}

async function mapSet(db, system, type, id, targetType, targetId) {
    await db.prepare(`INSERT INTO legacy_id_map (source_system, source_type, source_id, target_type, target_id) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(source_system, source_type, source_id) DO UPDATE SET target_type = excluded.target_type, target_id = excluded.target_id`)
        .run(String(system), String(type), String(id), String(targetType), String(targetId));
}

module.exports = { ensurePublicId, getByPublicId, canonicalForRef, publicNow, canonicalSlug, publicIdOfRef,
    generateSlug, slugTaken, retireSlug, sanitizeTitle, detectLanguage,
    getBySlug, getById, insertPaste, findOwnedHash, updatePaste, listVersions, softDelete, hideForUndo, getUndoable, unhide, listPastes, recentlyChanged,
    countOwnerSince, lastPasteTime, hasLiked, toggleLike, incrementCopies, bumpViews, readBurn, takeBurnRead, burnedScreenshot, recordVisit, pruneVisits,
    setAi, setScreenshot, setVisibility, stats, statSeries, listForks, deleteAllForks,
    getProjections, upsertProjection, subjectsByUsername,
    mapGet, mapSet,
    SLUG_ADJECTIVES, SLUG_NOUNS,
};
