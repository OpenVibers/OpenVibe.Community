'use strict';

/**
 * Community's side of the unsafe-image review (VIS-6).
 *
 * An image paste goes to OpenVibe.Vision with its Media URL. Vision answers exactly one category:
 *
 *   fine          clear; the paste keeps the visibility its owner chose.
 *   sex_acts      private and NSFW: every public list, the Pulse feed, search and the sitemap leave it out;
 *                 the owner can still open it, and an adults-only section can use it later.
 *   minor_sexual  private, NSFW and quarantined, with the operator report id Vision made. The hard line is
 *                 always blocked, whoever posted it.
 *
 * If Vision cannot answer, the paste is made private and stays pending: an unreviewed image is never public.
 * Text pastes are not sent. No image bytes are copied here; Community keeps only the Media link it already had.
 */
const { serviceAuth } = require('openvibe-contracts');

/**
 * A pending or hidden review keeps a paste the owner's alone (no public, link or people audience), whatever the owner
 * asks later. One rule for every path that can widen a paste: the paste API, the bulk action and the share sheet.
 */
const reviewHidden = (p) => Boolean(p) && (p.review_status === 'pending' || ['sex_acts', 'minor_sexual'].includes(p.review_category));

// The failure path records the paste's current audience for the retry: after an earlier review, or with no request kept.
const RECORD_NOW = "(review_status IN ('clear', 'hidden', 'quarantined') OR (review_status IS NULL AND review_requested_visibility IS NULL))";

/**
 * An audience set by hand while a review is pending (only private is accepted then) is the one a clearing retry
 * restores, as recording-pictures.js does for a recording's audience. SET clauses for the hand_audience writers.
 */
const HELD_REQUEST = (visibility, audience) => `review_requested_visibility = CASE WHEN review_status = 'pending' THEN ${visibility} ELSE review_requested_visibility END,
    review_requested_audience = CASE WHEN review_status = 'pending' THEN ${audience} ELSE review_requested_audience END`;

function createPasteReview({ config, fetchImpl = globalThis.fetch, log = console } = {}) {
    const base = String((config.vision && config.vision.url) || process.env.OV_VISION_URL || process.env.VISION_URL || '').replace(/\/+$/, '');
    const enabled = Boolean(base && config.oauth && config.oauth.clientSecret);
    const tokens = enabled ? serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.vision',
        scope: 'vision.image.review',
        fetchImpl,
    }) : null;

    async function classify({ paste, imageUrl }, retried = false) {
        const mediaId = /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(paste.media_ref || '')) ? paste.media_ref : null;
        const res = await fetchImpl(`${base}/api/v1/review`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(await tokens.authHeaders()) },
            body: JSON.stringify({
                object_type: 'community.paste',
                object_id: paste.slug,
                object_app: 'community',
                media_object_id: mediaId,
                media_app: mediaId ? 'community' : null,
                owner_subject: paste.owner_subject || null,
                image_url: imageUrl,
                preview_url: imageUrl,
            }),
            signal: AbortSignal.timeout(20000),
        });
        if (res.status === 401 && !retried) { try { tokens.invalidate(); } catch { /* older client */ } return await classify({ paste, imageUrl }, true); }
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new Error(`Vision review ${res.status}: ${(body && (body.detail || body.code)) || 'failed'}`);
        if (!body || !['fine', 'sex_acts', 'minor_sexual'].includes(body.category)) throw new Error('Vision review returned no known category');
        return body;
    }

    /**
     * A hidden paste is the owner's alone, so the share row must close too: after the sharing pilot the
     * share audience is the authority (server/sharing.js), and the old visibility column alone would let
     * canView reopen it. Members, pending transfers and access requests are removed for the same reason.
     */
    async function closeShares(db, paste) {
        await closeAudience(db, paste);
        await db.prepare("DELETE FROM share_members WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").run(paste.slug);
        await db.prepare("UPDATE share_transfers SET state = 'cancelled' WHERE service = 'community' AND kind = 'paste' AND resource_id = ? AND state = 'pending'").run(paste.slug);
        await db.prepare("UPDATE share_access_requests SET state = 'dismissed' WHERE service = 'community' AND kind = 'paste' AND resource_id = ? AND state = 'pending'").run(paste.slug);
    }

    /**
     * A review that could not answer only makes the share row private: the people it names, a pending transfer and
     * access requests stay, so a retry that clears the picture gives it back to the same people. While it is pending,
     * canViewPaste lets only its owner in, and a transfer cannot be accepted (sharing.js onOwnerChange).
     */
    async function closeAudience(db, paste) {
        await db.prepare("UPDATE shares SET audience = 'private', revision = revision + 1 WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").run(paste.slug);
    }

    /** A paste the review closed is not public, so its board thread is hidden (a retry that clears it decides again). */
    async function hideThread(db, paste) {
        await require('../comments/forum-links').hidePasteThread(db, paste.slug, false);
    }

    /**
     * Write one category. Exported so a test or an operator route can apply the same three labels. Given the picture
     * the answer is about (imageUrl), it is written only while the paste still shows that picture: a late answer about
     * a replaced picture must not overwrite the newer picture's review (a stale "fine" would reopen a hidden paste).
     */
    async function applyCategory(db, paste, category, reportId = null, imageUrl = null) {
        if (!['fine', 'sex_acts', 'minor_sexual'].includes(category)) throw new Error(`unknown review category: ${category}`);
        if (category === 'minor_sexual' && reportId && !/^vor_[0-9A-HJKMNP-TV-Z]{26}$/.test(reportId)) throw new Error('invalid operator report id');
        const same = imageUrl ? ' AND screenshot_url = ?' : '';
        const pic = imageUrl ? [imageUrl] : [];
        // A hidden paste's updated_at moves, so the next Search scan sends its tombstone (it reads pastes changed since the last one).
        let n;
        if (category === 'fine') {
            n = (await db.prepare(`UPDATE pastes SET review_category = 'fine', review_status = 'clear', review_report_id = NULL, reviewed_at = ov_now() WHERE id = ?${same}`).run(paste.id, ...pic)).changes;
        } else if (category === 'sex_acts') {
            n = (await db.prepare(`UPDATE pastes SET visibility = 'private', is_nsfw = 1, review_category = 'sex_acts', review_status = 'hidden', review_report_id = NULL, reviewed_at = ov_now(), updated_at = ov_now() WHERE id = ?${same}`).run(paste.id, ...pic)).changes;
        } else {
            n = (await db.prepare(`UPDATE pastes SET visibility = 'private', is_nsfw = 1, review_category = 'minor_sexual', review_status = 'quarantined', review_report_id = ?, reviewed_at = ov_now(), updated_at = ov_now() WHERE id = ?${same}`).run(reportId, paste.id, ...pic)).changes;
            log.error(`[Pastes] ${paste.slug} quarantined: sexual content involving a minor; operator report ${reportId || '(missing)'}`);
        }
        // The picture was replaced while Vision looked at the old one: the newer picture's review decides, not this answer.
        if (!n) return await db.prepare('SELECT * FROM pastes WHERE id = ?').get(paste.id);
        // The share row closes after the paste is marked: a share-sheet change in between then either sees the mark
        // (and is refused) or lands first and is closed here.
        if (category !== 'fine') await closeShares(db, paste);
        // Its Pastes board thread goes too, after the mark for the same reason: a private paste's comments are not public.
        if (category !== 'fine') await hideThread(db, paste);
        return await db.prepare('SELECT * FROM pastes WHERE id = ?').get(paste.id);
    }

    /** Review one image paste; a failure is closed (private + pending), never public. */
    async function reviewPaste(db, paste, imageUrl) {
        if (!enabled || !paste || paste.type !== 'screenshot' || !imageUrl) return null;
        try {
            const out = await classify({ paste, imageUrl });
            const row = await applyCategory(db, paste, out.category, out.report && out.report.id ? out.report.id : null, imageUrl);
            if (out.category === 'sex_acts') log.warn(`[Pastes] ${paste.slug} hidden: the review found sex acts or porn`);
            return row;
        } catch (err) {
            // A paste that was reviewed before (a replaced picture), or one older than the review, keeps the audience it
            // has now for the retry, read in this statement (the upload's request is stale: a later link-only choice must
            // not come back public). A new upload's request is already written, and a pending one keeps the one it has.
            await db.prepare(`UPDATE pastes SET
                    review_requested_audience = CASE WHEN ${RECORD_NOW} THEN COALESCE((SELECT s.audience FROM shares s
                        WHERE s.service = 'community' AND s.kind = 'paste' AND s.resource_id = pastes.slug),
                        CASE visibility WHEN 'public' THEN 'public' WHEN 'unlisted' THEN 'link' ELSE 'private' END) ELSE review_requested_audience END,
                    review_requested_visibility = CASE WHEN ${RECORD_NOW} THEN visibility ELSE review_requested_visibility END,
                    review_requested_nsfw = CASE WHEN ${RECORD_NOW} THEN is_nsfw ELSE review_requested_nsfw END,
                    visibility = 'private', is_nsfw = 1, review_status = 'pending', updated_at = ov_now() WHERE id = ?`).run(paste.id);
            await closeAudience(db, paste).catch(() => {});
            // Not swallowed: a thread left on the board would publish what was said under a private paste.
            await hideThread(db, paste);
            log.warn(`[Pastes] ${paste.slug}: review failed, the paste stays private and pending (${String((err && err.message) || err).slice(0, 200)})`);
            return await db.prepare('SELECT * FROM pastes WHERE id = ?').get(paste.id);
        }
    }

    return { enabled, classify, reviewPaste, applyCategory, closeShares };
}

module.exports = { createPasteReview, reviewHidden, HELD_REQUEST };
