'use strict';
/**
 * A stand-in for OpenVibe.Media: the v1 file store (POST /api/v1/community/files, multipart `file`), image
 * normalization, and Object API v2 upload (POST /api/v2/community/objects → PUT /:id/content → POST /:id/complete), with a
 * Network service token for openvibe.media holding media.object.upload. Keeps each finished upload's raw
 * bytes (and, for v2, its kind, visibility and owner) so tests can check what left Community.
 */
const http = require('http');
const crypto = require('crypto');
const { serviceAuth, ids } = require('openvibe-contracts');

function start({ publicPem, issuer }) {
    const uploads = [];
    const deletes = [];             // v2 object ids a DELETE removed
    const pending = new Map();      // v2 objects between init and complete
    const attachments = new Map();  // the composer's attachments (att_…), by id
    const keeps = [];               // the keeps: { id, subject, message_id }
    let failNext = false;
    let downloadCalls = 0;
    let busyDownloads = 0;
    let failNextDelete = false;
    const viewCounts = new Map();
    const viewReal = new Map();
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            const body = Buffer.concat(chunks);
            if (req.method === 'GET' && req.url === '/healthz') return json(200, { ok: true, service: 'mock-media' });
            if (req.method === 'GET' && req.url.startsWith('/api/v1/views/counts')) {
                const q = new URL(req.url, 'http://mock-media').searchParams;
                const real = q.get('real') === '1';
                if (real) {
                    const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.media' });
                    if (!v.ok) return json(401, { code: v.code, error: v.reason });
                    if (!(v.claims.cap || []).includes('media.object.read')) return json(403, { code: 'capability.denied', error: 'not granted' });
                }
                const keys = [];
                if (q.get('refs')) { try { for (const r of JSON.parse(q.get('refs'))) keys.push({ service: r.service, kind: r.kind, id: String(r.id) }); } catch { /* */ } }
                else if (q.get('service') && q.get('kind') && q.get('id')) keys.push({ service: q.get('service'), kind: q.get('kind'), id: String(q.get('id')) });
                const counts = {};
                for (const r of keys) {
                    const k = `${r.service}:${r.kind}:${r.id}`;
                    const pub = viewCounts.get(k), realEntry = viewReal.get(k);
                    if (pub == null && realEntry == null) continue;
                    counts[k] = { views: pub == null ? 0 : pub, peak_concurrent: null, ...(real && realEntry ? { real: realEntry } : {}) };
                }
                if (!q.get('refs') && keys.length === 1) {
                    const k = `${keys[0].service}:${keys[0].kind}:${keys[0].id}`;
                    return json(200, { ref: keys[0], counts: counts[k] || { views: 0, peak_concurrent: null } });
                }
                return json(200, { counts });
            }
            // The composer's attachments (composer.attachment@1): a service reads one for the person it names
            // (X-OV-Subject) and keeps it with the message it belongs to. Another person's is a 404, like one
            // that does not exist.
            const att = req.url.match(/^\/api\/v1\/attachments\/(att_[0-9A-HJKMNP-TV-Z]{26})(\/keep)?$/);
            if (att) {
                const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.media' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                const caps = v.claims.cap || [];
                if (!caps.includes('media.object.read') && !caps.includes('media.object.upload')) return json(403, { code: 'capability.denied', error: 'not granted' });
                const subject = req.headers['x-ov-subject'] || null;
                const one = attachments.get(att[1]);
                if (!one || (subject && one.subject !== subject)) return json(404, { code: 'media.attachment.not_found', error: 'no such attachment for this person' });
                if (att[2] === '/keep') {
                    const b = JSON.parse(body.toString() || '{}');
                    keeps.push({ id: att[1], subject, message_id: b.message_id });
                    one.kept = (one.kept || []).concat([b.message_id]);
                    return json(200, { id: att[1], message_id: b.message_id, kept: one.kept });
                }
                return json(200, { id: att[1], kind: one.kind, name: one.name, mime: one.mime, size: one.size, url: one.url,
                    poster: one.poster || null, playback: one.playback || null,
                    duration_s: one.duration_s != null ? one.duration_s : null,
                    width: one.width != null ? one.width : null, height: one.height != null ? one.height : null });
            }
            // A public object's bytes (a private one is reached through /download, below). ?w=&fmt= asks
            // for Media's resized variant: answer webp with the width in the body, as Media would.
            const open = req.url.match(/^\/o\/(med_[0-9A-Z]+)(\?[^#]*)?$/);
            if (open && req.method === 'GET') {
                const o = uploads.find((u) => u.key === open[1]);
                if (!o) return json(404, { error: 'not found' });
                const q = new URL(req.url, 'http://mock-media').searchParams;
                // Like Media: a private object's bytes only through the signed URL /download gave out.
                if (o.visibility === 'private' && !q.get('sig')) return json(404, { error: 'not found' });
                if (q.get('w')) {
                    res.writeHead(200, { 'Content-Type': 'image/webp' });
                    return res.end(Buffer.concat([Buffer.from(`WEBP-${q.get('w')}-${q.get('fmt') || 'webp'}`), o.bytes]));
                }
                res.writeHead(200, { 'Content-Type': o.mime }); return res.end(o.bytes);
            }
            const del = req.url.match(/^\/api\/v2\/community\/objects\/(med_[0-9A-Z]+)$/);
            if (del && req.method === 'DELETE') {
                const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.media' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('media.object.delete')) return json(403, { code: 'capability.denied', error: 'not granted' });
                if (failNextDelete) { failNextDelete = false; return json(500, { error: 'delete failed' }); }
                const i = uploads.findIndex((u) => u.key === del[1]);
                if (i < 0) return json(404, { code: 'media.object.not_found' });
                uploads.splice(i, 1);
                deletes.push(del[1]);
                return json(200, { id: del[1], lifecycle_status: 'deleted' });
            }
            // GET /api/v2/community/objects/:id — the metadata Community reads to check a picture the person uploaded.
            const meta = req.url.match(/^\/api\/v2\/community\/objects\/(med_[0-9A-Z]+)(?:\?.*)?$/);
            if (meta && req.method === 'GET') {
                const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.media' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('media.object.read')) return json(403, { code: 'capability.denied', error: 'not granted' });
                const o = uploads.find((u) => u.key === meta[1]);
                if (!o) return json(404, { code: 'media.object.not_found' });
                return json(200, { id: o.key, owner: { subject: o.owner || null, app: null }, lifecycle_status: 'ready',
                    mime_type: o.mime, size_bytes: (o.bytes || Buffer.alloc(0)).length, public_url: `http://127.0.0.1:${server.address().port}/o/${o.key}`,
                    metadata: { filename: o.name } });
            }
            const v2 = req.url.match(/^\/api\/v2\/community\/objects(?:\/(med_[0-9A-Z]+)\/(content|complete|download))?(?:\?.*)?$/);
            const normalize = req.method === 'POST' && req.url === '/api/v2/community/objects/normalize-image';
            if (!v2 && !normalize && (req.method !== 'POST' || req.url !== '/api/v1/community/files')) return json(404, { error: 'not found' });
            const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.media' });
            if (!v.ok) return json(401, { code: v.code, error: v.reason });
            const verb = v2 && req.method === 'GET' ? 'media.object.read' : req.method === 'DELETE' ? 'media.object.delete' : 'media.object.upload';
            if (!(v.claims.cap || []).includes(verb)) return json(403, { code: 'capability.denied', error: 'not granted' });
            if (normalize) {
                const { stripImageMetadata } = require('../../server/media/strip-metadata');
                res.writeHead(200, { 'Content-Type': req.headers['content-type'] || 'application/octet-stream' });
                return res.end(stripImageMetadata(body, req.headers['content-type']));
            }
            if (v2 && req.method === 'GET' && v2[2] === 'download') {
                downloadCalls += 1;
                // Media's per-caller read limit (120 a minute): a 429 with Retry-After, before any work.
                if (busyDownloads > 0) { busyDownloads -= 1; res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '7' }); return res.end(JSON.stringify({ code: 'media.rate_limited' })); }
                const o = uploads.find((u) => u.key === v2[1]);
                if (!o) return json(404, { code: 'media.object.not_found' });
                // Private objects answer a short-lived signed URL of their own, with its expiry, as Media does.
                const base = `http://127.0.0.1:${server.address().port}/o/${o.key}`;
                if (o.visibility !== 'private') return json(200, { url: base, expires_at: null, public: true });
                const exp = Math.floor(Date.now() / 1000) + 3600;
                return json(200, { url: `${base}?exp=${exp}&sig=mock`, expires_at: new Date(exp * 1000).toISOString(), public: false });
            }
            if (v2 && req.method === 'GET' && v2[1] && !v2[2]) {
                const o = uploads.find((u) => u.key === v2[1]);
                if (!o) return json(404, { code: 'media.object.not_found' });
                return json(200, { id: o.key, owner: { subject: o.owner || null }, lifecycle_status: 'ready', mime_type: o.mime,
                    size_bytes: o.bytes.length, metadata: { filename: o.name }, public_url: `http://127.0.0.1:${server.address().port}/o/${o.key}` });
            }
            if (v2 && req.method === 'DELETE' && v2[1]) {
                const i = uploads.findIndex((u) => u.key === v2[1]);
                if (i < 0) return json(404, { code: 'media.object.not_found' });
                uploads.splice(i, 1); deletes.push(v2[1]);
                return json(200, { id: v2[1], lifecycle_status: 'deleted' });
            }
            if (v2) {
                if (req.method === 'POST' && !v2[1]) {
                    if (failNext) { failNext = false; return json(500, { error: 'disk full' }); }
                    const b = JSON.parse(body.toString() || '{}');
                    // Like Media: the same owner's ready object with the same hash answers as a duplicate unless keep_both.
                    const owner = req.headers['x-ov-subject'] || null;
                    const same = owner && b.content_hash && !['1', 'true'].includes(String(b.keep_both || '').toLowerCase())
                        && uploads.find((u) => u.v2 && u.owner === owner && u.content_hash === String(b.content_hash).toLowerCase());
                    if (same) return json(200, { duplicate: true, id: same.key, object: { id: same.key } });
                    const id = ids.newId('media');
                    pending.set(id, { ...b, owner: req.headers['x-ov-subject'] || null });
                    return json(201, { id, object: { id } });
                }
                const o = pending.get(v2[1]);
                if (!o && req.method === 'PUT' && uploads.some((u) => u.key === v2[1])) return json(409, { code: 'media.object.conflict', error: 'Object is ready' });
                if (!o) return json(404, { code: 'media.object.not_found' });
                if (req.method === 'PUT' && v2[2] === 'content') { o.bytes = body; o.mime = String(req.headers['content-type'] || ''); return json(200, { id: v2[1], size_bytes: body.length }); }
                if (req.method === 'POST' && v2[2] === 'complete') {
                    const hash = crypto.createHash('sha256').update(o.bytes || Buffer.alloc(0)).digest('hex');
                    if (hash !== o.content_hash) return json(400, { code: 'media.object.hash_mismatch' });
                    pending.delete(v2[1]);
                    uploads.push({ key: v2[1], name: o.filename || 'upload.bin', mime: o.mime, bytes: o.bytes, claims: v.claims, kind: o.kind, visibility: o.visibility, owner: o.owner, v2: true, content_hash: hash });
                    return json(200, { id: v2[1], lifecycle_status: 'ready' });
                }
                return json(404, { error: 'not found' });
            }
            if (failNext) { failNext = false; return json(500, { error: 'disk full' }); }
            // Pull the `file` part out of the multipart body.
            const m = String(req.headers['content-type']).match(/boundary=(?:"([^"]+)"|([^;]+))/);
            const boundary = m && (m[1] || m[2]);
            const parts = body.toString('latin1').split(`--${boundary}`);
            const part = parts.find((p) => /name="file"/.test(p)) || '';
            const headerEnd = part.indexOf('\r\n\r\n');
            const head = part.slice(0, headerEnd);
            const bytes = Buffer.from(part.slice(headerEnd + 4, part.length - 2), 'latin1');
            const name = (head.match(/filename="([^"]*)"/) || [])[1] || 'upload.bin';
            const mime = ((head.match(/Content-Type:\s*([^\r\n]+)/i) || [])[1] || 'application/octet-stream').trim();
            const key = `${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12)}-${name}`;
            uploads.push({ key, name, mime, bytes, claims: v.claims });
            json(201, { key, url: `/f/${key}`, size: bytes.length, mime });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        uploads, deletes, keeps,
        /** Put a composer attachment in the store (what a person's upload would have left there). */
        addAttachment: (a) => { attachments.set(a.id, a); return a; },
        attachment: (id) => attachments.get(id),
        failNext: () => { failNext = true; },
        /** How many /download calls Media has answered (signed URLs asked for). */
        downloadCalls: () => downloadCalls,
        /** The next n /download calls answer 429, as Media's per-caller limit does. */
        busyDownloads: (n = 1) => { busyDownloads = n; },
        failNextDelete: () => { failNextDelete = true; },
        setViews: (pub = {}, real = {}) => { for (const [k, v] of Object.entries(pub)) viewCounts.set(k, Number(v) || 0); for (const [k, v] of Object.entries(real)) viewReal.set(k, v); },
        close: () => new Promise((r) => server.close(r)),
    })));
}

module.exports = { start };
