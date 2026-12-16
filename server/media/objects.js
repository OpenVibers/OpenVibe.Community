'use strict';

/**
 * OpenVibe.Media Object API v2 client — images on forum posts (WS-J task 2) and screenshot pastes. Community keeps a
 * `med_` reference and the public URL; the bytes live in Media under the `community` tenant, owned by
 * the person who attached them (X-OV-Subject), with Community's service token (media.object.upload,
 * namespace community):
 *
 *   POST /api/v2/community/objects/normalize-image  raw image → oriented pixels with image metadata removed
 *   POST /api/v2/community/objects                 init { kind, visibility: 'unlisted', size_bytes, mime_type, filename, content_hash }
 *   PUT  /api/v2/community/objects/:id/content     the bytes
 *   POST /api/v2/community/objects/:id/complete    Media checks size, hash and type → ready
 *   DELETE /api/v2/community/objects/:id           soft delete (this tenant only; a legacy Live paste answers 404)
 *   POST /internal/community/legacy-paste-screenshots/:id/retire
 *                                                  the legacy:live:paste:<slug> screenshot in Media's live tenant
 *
 * Public bytes are served at <media>/o/:id.
 */
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

function createMediaObjects({ config, fetchImpl = globalThis.fetch } = {}) {
    const configured = !!(config.oauth && config.oauth.clientSecret);
    const tokens = configured ? serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.media',
        scope: 'media.object.upload media.object.read media.object.delete',
        fetchImpl,
    }) : null;
    const base = `${config.mediaInternalUrl}/api/v2/community/objects`;
    const SIGNED_TTL_S = 3600; // Media's longest signed URL
    const URLS_KEPT_MAX = 20000;
    const urlsKept = new Map(); // object id -> { url, until }
    const urlsAsked = new Map(); // object id -> the call in flight

    async function request(method, url, { json, body, headers = {} } = {}, retried = false) {
        const h = { Accept: 'application/json', ...headers, ...(await tokens.authHeaders()) };
        if (json !== undefined) h['Content-Type'] = 'application/json';
        const res = await fetchImpl(url, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body, signal: AbortSignal.timeout(60_000) });
        if (res.status === 401 && !retried) { tokens.invalidate(); return await request(method, url, { json, body, headers }, true); }
        const data = await res.json().catch(() => null);
        if (!res.ok) {
            const err = new Error(`Media ${method} ${url.replace(/^https?:\/\/[^/]+/, '')} ${res.status}: ${(data && (data.detail || data.error)) || 'failed'}`);
            err.status = res.status; err.code = data && data.code;
            const wait = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
            if (wait > 0) err.retryAfter = Math.min(60, Math.ceil(wait));
            throw err;
        }
        return data || {};
    }

    async function call(method, path, opts = {}) {
        return await request(method, `${base}${path}`, opts);
    }

    /** Apply EXIF orientation in Media before its encoder removes camera and location metadata. */
    async function normalizeImage(buffer, mime, retried = false) {
        if (!configured) { const e = new Error('Image uploads need Community\'s service principal'); e.status = 503; throw e; }
        const headers = { Accept: mime, 'Content-Type': mime, ...(await tokens.authHeaders()) };
        const res = await fetchImpl(`${base}/normalize-image`, { method: 'POST', headers, body: buffer, signal: AbortSignal.timeout(60_000) });
        if (res.status === 401 && !retried) { tokens.invalidate(); return await normalizeImage(buffer, mime, true); }
        if (!res.ok) {
            const data = await res.json().catch(() => null);
            const err = new Error(`Media image normalization ${res.status}: ${(data && (data.detail || data.error)) || 'failed'}`);
            err.status = res.status; err.code = data && data.code; throw err;
        }
        if (String(res.headers.get('content-type') || '').split(';')[0].toLowerCase() !== String(mime).toLowerCase()) {
            throw Object.assign(new Error('Media returned an unexpected image type'), { status: 502 });
        }
        return Buffer.from(await res.arrayBuffer());
    }

    /**
     * Store one image. Media normalizes orientation and removes image metadata before its hash and size are recorded.
     * → { id (med_…), url, size_bytes, mime, content_hash }
     * owner: the person (usr_…) the object belongs to, when there is one; kind: 'file' (post images) or
     * 'screenshot' (screenshot pastes); visibility 'unlisted': served to anyone with the link (the object id is
     * unguessable), never listed on openvibe.media — the post or paste decides who sees the link.
     */
    async function uploadImage({ buffer, mime, filename, owner = null, kind = 'file', visibility = 'unlisted', source = 'community.attachment', normalized = false }) {
        if (!configured) { const e = new Error('Attachments need Community\'s service principal (OV_OAUTH_CLIENT_SECRET)'); e.status = 503; throw e; }
        // GIF has no EXIF orientation and Media's GIF variant path preserves animation, so do not re-encode it.
        if (!normalized && mime !== 'image/gif') buffer = await normalizeImage(buffer, mime);
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        // keep_both: every picture Community stores is its own object. Without it Media answers a picture the person
        // already stored with that object ({ duplicate: true }), whose content is already there, so the upload below
        // got 409 "Object is ready": a paste deleted and posted again failed every time (11-12). Community finds its own
        // duplicates first (a paste's source hash), and a post, a comment and a paste each delete their own object.
        const init = await call('POST', '', {
            json: { kind, visibility, size_bytes: buffer.length, mime_type: mime, filename, content_hash: sha256, keep_both: true,
                metadata: { source, orientation_status: 'orientation applied' } },
            headers: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(owner || '')) ? { 'X-OV-Subject': owner } : {},
        });
        const id = init.id || (init.object && init.object.id);
        if (!/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id || ''))) throw Object.assign(new Error('Media returned no object id'), { status: 502 });
        await call('PUT', `/${id}/content`, { body: buffer, headers: { 'Content-Type': mime } });
        await call('POST', `/${id}/complete`, { json: { content_hash: sha256 } });
        return { id, url: `${config.mediaUrl}/o/${id}`, size_bytes: buffer.length, mime, content_hash: sha256 };
    }

    /** One object's metadata (GET /api/v2/community/objects/:id): owner, kind, mime and public URL. */
    async function object(id) {
        return await call('GET', `/${encodeURIComponent(String(id))}`);
    }

    /**
     * A usable URL for one object's bytes: its public address, or a short-lived signed URL for a private
     * object. Used by Community's screenshot proxy, which checks canView before asking.
     */
    async function askDownload(id, retried = false) {
        try {
            return await call('GET', `/${encodeURIComponent(String(id))}/download?format=json&ttl=${SIGNED_TTL_S}`);
        } catch (err) {
            if (err.status === 401 && !retried) { tokens.invalidate(); return await askDownload(id, true); }
            throw err;
        }
    }

    // Every paste screenshot is a private object, so each card's picture needs a signed URL. Asking Media for a
    // new one on every image request spent Community's whole read allowance (120 a minute, one caller for every
    // visitor): on 12-16, just after a restart, one person paging quickly through the pastes got 34 cards drawn
    // as their alt text. A signed URL is good until its expires_at, so it is kept until a minute before that (a
    // public one for ten minutes), and the same object asked for twice at once shares one call.
    function keepUrl(id, out) {
        if (!out || !out.url) return;
        const exp = out.expires_at ? Date.parse(out.expires_at) : NaN;
        const until = Number.isFinite(exp) ? exp - 60_000 : Date.now() + 10 * 60_000;
        if (until <= Date.now()) return;
        if (urlsKept.size >= URLS_KEPT_MAX) urlsKept.delete(urlsKept.keys().next().value);
        urlsKept.set(id, { url: out.url, until });
    }

    async function downloadUrl(id) {
        const key = String(id);
        const kept = urlsKept.get(key);
        if (kept && kept.until > Date.now()) return kept.url;
        if (kept) urlsKept.delete(key);
        let asking = urlsAsked.get(key);
        if (!asking) {
            asking = askDownload(key)
                .then((out) => { keepUrl(key, out); return out && out.url ? out.url : null; })
                .finally(() => urlsAsked.delete(key));
            urlsAsked.set(key, asking);
        }
        return await asking;
    }

    /**
     * Soft-delete one object from Media (a screenshot's old unlisted copy after it moved private).
     * Needs media.object.delete in the community tenant. A 404 is NOT "already gone": Media answers
     * it for an object outside the caller's tenant (a legacy Live paste, media.object.legacy_managed
     * on the direct route), and the move script must keep the reference and retire that object
     * through retireLegacyPaste instead. An older Community v1 file is in this tenant and answers
     * 409 media.object.legacy_managed; the move script retires it the same way, after its reference
     * check.
     */
    async function deleteObject(id) {
        urlsKept.delete(String(id));
        await call('DELETE', `/${encodeURIComponent(String(id))}`);
        return { deleted: true };
    }

    /**
     * Retire one legacy object through Media's internal route: a Live paste screenshot in the live
     * tenant (deleteObject answers 404) or a Community v1 file in this tenant (deleteObject answers
     * 409 media.object.legacy_managed). Media accepts those two legacy shapes only, only for
     * Community's service principal; a repeat is a no-op (changed:false). Needs media.object.delete.
     */
    async function retireLegacyPaste(id) {
        if (!configured) { const e = new Error('Retiring a Media object needs Community\'s service principal (OV_OAUTH_CLIENT_SECRET)'); e.status = 503; throw e; }
        const out = await request('POST', `${config.mediaInternalUrl}/internal/community/legacy-paste-screenshots/${encodeURIComponent(String(id))}/retire`);
        return { retired: true, changed: !!(out && out.changed), ...(out && out.retention_until ? { retention_until: out.retention_until } : {}) };
    }

    // The composer's attachments (composer.attachment@1): the files a person attaches to a message before it
    // is sent, kept by Media under an att_ id. A site reads one for the person it names and keeps it with the
    // message it belongs to.
    const attachmentsBase = `${config.mediaInternalUrl}/api/v1/attachments`;

    /**
     * One composer attachment, for the person it belongs to. Media checks the owner: an attachment that is not
     * the named person's is a 404, exactly like one that does not exist.
     */
    async function attachment(id, subject) {
        if (!configured) { const e = new Error('Attachments need Community\'s service principal (OV_OAUTH_CLIENT_SECRET)'); e.status = 503; throw e; }
        return await request('GET', `${attachmentsBase}/${encodeURIComponent(String(id))}`, { headers: { 'X-OV-Subject': String(subject || '') } });
    }

    /** Keep an attachment with the message it belongs to (the comment), so it lives as long as that message. */
    async function keepAttachment(id, subject, messageId) {
        if (!configured) { const e = new Error('Attachments need Community\'s service principal (OV_OAUTH_CLIENT_SECRET)'); e.status = 503; throw e; }
        return await request('POST', `${attachmentsBase}/${encodeURIComponent(String(id))}/keep`,
            { json: { message_id: String(messageId) }, headers: { 'X-OV-Subject': String(subject || '') } });
    }

    return { configured, uploadImage, normalizeImage, object, downloadUrl, deleteObject, retireLegacyPaste, attachment, keepAttachment };
}

module.exports = { createMediaObjects };
