'use strict';
/**
 * Follow a forum (migrations/0042_forum_follows.sql; plan AD.43 §9.3, Codex's walk 12-08: "no in-site forum Follow").
 * A signed-in person follows a forum they can read. Each new topic in a public forum (never a members-only forum or
 * topic) reaches its followers, the author left out, as one network notification each (Network's
 * /internal/notifications/push-bulk, 1,000 people a call, grant network.notifications.push).
 *
 *   state(spaceId, subjectId)           → { following, followers }
 *   set(spaceId, subjectId, on)         → { following, followers }
 *   threadCreated(thread, space)        tells the followers; never throws (a missed notice never fails a post)
 */
const { serviceAuth } = require('openvibe-contracts');

const CHUNK = 1000;

function createFollows({ db, config, fetchImpl = globalThis.fetch, log = console } = {}) {
    const base = String(config.networkInternalUrl || config.networkUrl || '').replace(/\/+$/, '');
    let tokens = null;
    const tokenClient = () => (tokens = tokens || serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'network.notifications.push',
        fetchImpl,
    }));

    async function count(spaceId) {
        const row = await db.prepare('SELECT COUNT(*) AS n FROM forum_follows WHERE space_id = ?').get(spaceId);
        return Number(row && row.n) || 0;
    }

    async function state(spaceId, subjectId) {
        const mine = subjectId ? await db.prepare('SELECT 1 AS ok FROM forum_follows WHERE space_id = ? AND subject_id = ?').get(spaceId, subjectId) : null;
        return { following: !!mine, followers: await count(spaceId) };
    }

    async function set(spaceId, subjectId, on) {
        if (on) await db.prepare('INSERT INTO forum_follows (space_id, subject_id) VALUES (?, ?) ON CONFLICT (space_id, subject_id) DO NOTHING').run(spaceId, subjectId);
        else await db.prepare('DELETE FROM forum_follows WHERE space_id = ? AND subject_id = ?').run(spaceId, subjectId);
        return await state(spaceId, subjectId);
    }

    /** Who hears of a new topic: the forum's followers, never its author. */
    async function audience(spaceId, authorSubject) {
        const rows = await db.prepare('SELECT subject_id FROM forum_follows WHERE space_id = ? ORDER BY created_at, subject_id').all(spaceId);
        return rows.map((r) => r.subject_id).filter((s) => s && s !== authorSubject);
    }

    async function push(subjects, note, retried = false) {
        const res = await fetchImpl(`${base}/internal/notifications/push-bulk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(await tokenClient().authHeaders()) },
            body: JSON.stringify({ subjects, ...note }),
            signal: AbortSignal.timeout(8000),
        });
        if (res.status === 401 && !retried) { tokenClient().invalidate(); return await push(subjects, note, true); }
        if (!res.ok) throw new Error(`push-bulk ${res.status}`);
    }

    async function threadCreated(thread, space) {
        try {
            if (!thread || !space || space.visibility !== 'public' || space.members_only_owner || thread.members_only_owner) return 0;
            const subjects = await audience(space.id, thread.author_subject);
            if (!subjects.length) return 0;
            const title = String(thread.title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
            const note = {
                type: 'GENERIC', service: 'community', category: 'social',
                title: `New in ${String(space.name || 'a forum you follow').slice(0, 80)}`, message: title,
                url: `${String(config.baseUrl || '').replace(/\/+$/, '')}/forum/${encodeURIComponent(space.slug)}/${encodeURIComponent(thread.slug)}`,
            };
            for (let i = 0; i < subjects.length; i += CHUNK) await push(subjects.slice(i, i + CHUNK), note);
            return subjects.length;
        } catch (err) {
            log.warn('[Forum] follow notifications not sent:', err.message);
            return 0;
        }
    }

    return { state, set, threadCreated };
}

module.exports = { createFollows };
