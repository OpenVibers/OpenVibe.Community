'use strict';
/**
 * A stand-in for OpenVibe.Network: JWKS + the token endpoint, with a real RS256 key pair.
 *
 * Also the Wave-1 service-principal surface Community uses in 'community' authority mode:
 *   - client_credentials grants (form-encoded, as openvibe-contracts' token client sends them)
 *     mint service tokens with the requested audience and scope as capabilities;
 *   - POST /internal/identity/resolve-batch (and GET /internal/identity/resolve?username=) answer from `directory` and insist on a service
 *     token for openvibe.network holding identity.subject.resolve.
 * signService() mints tokens as another service (e.g. Live) would present them to Community.
 */
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { serviceAuth, ids } = require('openvibe-contracts');

function start({ clientSecret = 'shh' } = {}) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const grants = [];
    const resolveCalls = [];
    const pushes = [];   // POST /internal/notifications/push bodies
    const keyCalls = []; // GET /api/v1/people/:subject/keys: who asked, with which token (the Locker's directory)
    const lockerKeys = {}; // subject id → { subject, ecdh_public, signing_public, fingerprint }
    const issued = [];      // every client-credentials access token handed out (security-secrets.test.js looks for them)
    const follows = new Map(); // follower subject → [{ target_type, target_id }]
    const agents = {}; // agt_ id → { name, status, owner_subject, grants: [capability, …] } for GET /internal/agents/:id
    let issuer = 'http://network.test';
    // "Use my public posts for AI training": subject → { use, revision } (unset: on at revision 0, as Network keeps it);
    // down: the check answers 503. checks: the subjects of every check asked.
    const aiTraining = { people: new Map(), down: false, checks: [] };

    // Network accounts: { network_user_id, subject_id, username, display_name, avatar_url }, plus
    // legacy ids other services registered: legacy[system][id] = subject_id.
    const directory = { users: [], legacy: { live: {} }, down: false };
    function addUser(u) {
        const user = { subject_id: ids.newId('user'), display_name: u.username, avatar_url: null, ...u };
        directory.users.push(user);
        return user;
    }
    const projection = (u) => (u ? { subject: { type: 'user', id: u.subject_id }, network_user_id: u.network_user_id, username: u.username, display_name: u.display_name, avatar_url: u.avatar_url, banned: !!u.banned, is_test: !!u.is_test } : null);

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/api/.well-known/jwks') return json(200, { public_key: publicPem, algorithm: 'RS256' });
            if (req.url === '/oauth/token' && req.method === 'POST') {
                let body = {};
                if (String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
                else { try { body = JSON.parse(raw); } catch { /* */ } }
                grants.push(body);
                if (body.client_secret !== clientSecret) return json(401, { error: 'invalid_client' });
                if (body.grant_type === 'client_credentials') {
                    const cap = String(body.scope || '').split(/\s+/).filter(Boolean);
                    const token = signService({ sub: `svc:${body.client_id}`, aud: [body.audience], cap });
                    issued.push(token);
                    return json(200, { access_token: token, token_type: 'Bearer', expires_in: 300 });
                }
                if (body.grant_type === 'authorization_code' && body.code !== 'good-code') return json(400, { error: 'invalid_grant' });
                if (body.grant_type === 'refresh_token' && body.refresh_token !== 'refresh-1') return json(400, { error: 'invalid_grant' });
                if (body.grant_type === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
                    // A FedCM assertion: must be one of ours (signed with our key) and carry a nonce.
                    try { const a = jwt.verify(body.assertion, publicPem, { algorithms: ['RS256'] }); if (!a.nonce) throw new Error('no nonce'); }
                    catch (e) { return json(400, { error: 'invalid_grant', error_description: `assertion rejected: ${e.message}` }); }
                }
                const user = { id: 7, username: 'alex', display_name: 'Alex', role: 'user' };
                return json(200, { access_token: sign(user), refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 86400, user, preferences: { theme: 'vibe' } });
            }
            if (req.url === '/oauth/revoke') return json(200, { ok: true });
            // GET /api/v1/me/follows?type=&cursor=&limit= — what the caller follows (the Feed's following filter).
            if (req.url.startsWith('/api/v1/me/follows') && req.method === 'GET') {
                let sub = null;
                try { sub = jwt.verify(String(req.headers.authorization || '').slice(7), publicPem, { algorithms: ['RS256'], issuer }).sub; } catch { /* anonymous */ }
                if (!sub) return json(401, { code: 'auth.required', error: 'sign in' });
                const q = new URL(req.url, 'http://x').searchParams;
                const type = q.get('type');
                // A person token may name its Network id in `sub` (a legacy id): follow the subject it resolves to.
                const person = directory.users.find((u) => String(u.network_user_id) === String(sub) || u.subject_id === String(sub));
                const items = (follows.get(person ? person.subject_id : String(sub)) || []).filter((f) => !type || f.target_type === type)
                    .map((f) => ({ ...f, active: true, created_at: new Date().toISOString() }));
                return json(200, { items, next_cursor: null });
            }
            // The Locker key directory: a PERSON route (Network server/locker/keys.js), never a service token.
            const keyPath = /^\/api\/v1\/people\/([^/]+)\/keys$/.exec(req.url);
            if (keyPath && req.method === 'GET') {
                const subject = decodeURIComponent(keyPath[1]);
                const auth = String(req.headers.authorization || '');
                keyCalls.push({ subject, authorization: auth });
                try { jwt.verify(auth.slice(7), publicPem, { algorithms: ['RS256'], issuer }); }
                catch { return json(401, { error: 'unauthorized' }); }
                const found = lockerKeys[subject];
                return found ? json(200, found) : json(404, { code: 'locker.no_keys', error: 'no keys' });
            }
            if (req.url === '/internal/identity/test-subjects' && req.method === 'GET') {
                const auth = String(req.headers.authorization || '');
                const v = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('identity.subject.resolve')) return json(403, { code: 'capability.denied', error: 'not granted' });
                resolveCalls.push({ test_subjects: true });
                if (directory.down) return json(503, { error: 'down' });
                return json(200, { subjects: directory.users.filter((u) => u.is_test).map(projection) });
            }
            // GET /internal/agents/:agent — Network's owning-service read (slice 6): the agent's name, its
            // status and the delegated grants it still holds here. Capability network.project.read, as there.
            const agentPath = /^\/internal\/agents\/([^/]+)$/.exec(req.url);
            if (agentPath && req.method === 'GET') {
                const auth = String(req.headers.authorization || '');
                const v = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('network.project.read')) return json(403, { code: 'capability.denied', error: 'not granted' });
                const id = decodeURIComponent(agentPath[1]);
                const a = agents[id];
                if (!a) return json(404, { code: 'agent.not_found', detail: 'no such agent' });
                return json(200, {
                    agent: { id, subject: { type: 'agent', id }, name: a.name, status: a.status || 'active', owner: { type: 'user', id: a.owner_subject || null } },
                    grants: (a.grants || []).map((capability) => ({ capability, audience: 'openvibe.community', mode: 'auto', effective_mode: 'auto' })),
                    budgets: [],
                });
            }
            if (req.url === '/internal/identity/resolve-batch' && req.method === 'POST') {
                const auth = String(req.headers.authorization || '');
                const v = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('identity.subject.resolve')) return json(403, { code: 'capability.denied', error: 'not granted' });
                let body = {}; try { body = JSON.parse(raw); } catch { /* */ }
                resolveCalls.push(body);
                if (directory.down) return json(503, { error: 'down' });
                const results = {};
                if (Array.isArray(body.subject_ids)) {
                    for (const s of body.subject_ids) results[s] = projection(directory.users.find((u) => u.subject_id === s));
                } else {
                    for (const id of body.ids || []) {
                        const k = String(id);
                        if (body.system === 'network') results[k] = projection(directory.users.find((u) => String(u.network_user_id) === k));
                        else {
                            const sid = (directory.legacy[body.system] || {})[k];
                            results[k] = projection(sid ? directory.users.find((u) => u.subject_id === sid) : null);
                        }
                    }
                }
                return json(200, { results });
            }
            if (req.url === '/internal/ai-training/check' && req.method === 'POST') {
                const auth = String(req.headers.authorization || '');
                const v = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('network.ai_training.read')) return json(403, { code: 'capability.denied', error: 'not granted' });
                let body = {}; try { body = JSON.parse(raw); } catch { /* */ }
                aiTraining.checks.push(body.subjects || []);
                if (aiTraining.down) return json(503, { code: 'ai_training.unavailable' });
                const subjects = {};
                for (const s of body.subjects || []) {
                    const a = aiTraining.people.get(s) || { use: true, revision: 0 };
                    subjects[s] = { use_for_training: a.use, revision: a.revision };
                }
                return json(200, { subjects, checked_at: new Date().toISOString() });
            }
            if (req.url === '/internal/notifications/push' && req.method === 'POST') {
                const auth = String(req.headers.authorization || '');
                const v = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('network.notifications.push')) return json(403, { code: 'capability.denied', error: 'not granted' });
                let body = {}; try { body = JSON.parse(raw); } catch { /* */ }
                pushes.push(body);
                return json(201, { sent: true });
            }
            if (req.url.startsWith('/internal/identity/resolve?') && req.method === 'GET') {
                // GET /internal/identity/resolve?username= (Network #56): the current holder of a name, any case, a
                // leading @ ignored; 404 for nobody (or a banned account).
                const auth = String(req.headers.authorization || '');
                const v = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
                if (!v.ok) return json(401, { code: v.code, error: v.reason });
                if (!(v.claims.cap || []).includes('identity.subject.resolve')) return json(403, { code: 'capability.denied', error: 'not granted' });
                if (directory.down) return json(503, { error: 'down' });
                const name = String(new URL(req.url, 'http://x').searchParams.get('username') || '').replace(/^@/, '').toLowerCase();
                const u = directory.users.find((x) => String(x.username || '').toLowerCase() === name && !x.banned);
                return u ? json(200, projection(u)) : json(404, { code: 'identity.subject_not_found' });
            }
            // GET /api/v1/feed/items/ref?service=&type=&id= — Network's public feed card by ref: every item a
            // test names is public here; a test that needs a delisted or refused item injects its own fetchImpl.
            if (req.url.startsWith('/api/v1/feed/items/ref?') && req.method === 'GET') {
                const q = new URL(req.url, 'http://x').searchParams;
                const service = q.get('service') || '', type = q.get('type') || '', id = q.get('id') || '';
                return json(200, { item: { id: `f:${service}:${type}:${id}`, title: `${service}/${type} ${id}`,
                    url: `https://openvibe.community/feed/${encodeURIComponent(service)}/${encodeURIComponent(type)}/${encodeURIComponent(id)}`,
                    site_name: service, by: 'mock' } });
            }
            json(404, { error: 'not found' });
        });
    });
    function sign(claims, opts = {}) {
        // The Network mints person tokens with openvibe.network in `aud` (oauth-routes.js issueTokenPair); the SDK's
        // session verification checks the audience, so a session token here carries it unless a test says otherwise.
        return jwt.sign({ sub: claims.id, aud: ['openvibe.network'], ...claims }, privatePem, { algorithm: 'RS256', issuer, expiresIn: '1h', ...opts });
    }
    /** A client-credentials service token (identity.service-token-claims@1). */
    /** Sign exactly these claims (a test's own exp/iat stand), for typed tokens like delegated person tokens. */
    function signJwt(claims) {
        return jwt.sign(claims, privatePem, { algorithm: 'RS256' });
    }
    function signService({ sub = 'svc:live', actorType = 'service', aud = ['openvibe.community'], cap = [], iss = issuer, expSec = 300, key = privatePem, extra = {} } = {}) {
        const now = Math.floor(Date.now() / 1000);
        return serviceAuth.signServiceToken({ iss, sub, actor_type: actorType, aud, cap, iat: now, exp: now + expSec, jti: crypto.randomBytes(8).toString('hex'), ...extra }, key);
    }
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
        const url = `http://127.0.0.1:${server.address().port}`;
        issuer = url;
        resolve({
            url, grants, issued, resolveCalls, pushes, keyCalls, directory, addUser, sign, signService, signJwt, publicPem, agents, aiTraining,
            addFollow: (follower, targetType, targetId) => {
                const list = follows.get(follower) || [];
                if (!list.some((f) => f.target_type === targetType && f.target_id === targetId)) list.push({ target_type: targetType, target_id: targetId });
                follows.set(follower, list);
            },
            setKeys: (subjectId, keys) => { lockerKeys[subjectId] = keys; },
            close: () => new Promise((r) => server.close(r)),
        });
    }));
}

module.exports = { start };
