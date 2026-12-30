'use strict';

/**
 * Who is calling — resolved once per request into `req.viewer`:
 *
 *   { kind: 'anonymous' }
 *   { kind: 'user',    subject: 'usr_…'|null, staff, user: <JWT claims> }
 *       A browser with the Network user JWT (ov_token cookie or Bearer). The subject comes from
 *       the token's subject_id; older tokens without one are resolved through the Network.
 *       role admin/global_mod makes the viewer staff. X-OV-* headers are ignored for browsers.
 *   { kind: 'service', service: 'svc:live', claims, subject: 'usr_…'|'gst_…'|null, origin, sourceRef, staff }
 *       A first-party service holding a Network client-credentials token for audience
 *       openvibe.community. It names the person it acts for in X-OV-Subject; with no subject the
 *       write is anonymous, unless X-OV-Origin: ai says it is AI output (never attributed to a
 *       person: subject stays null). X-OV-Source-Ref may carry a JSON EntityRef (e.g. the stream).
 *       X-OV-Staff: 1 vouches that the acting person is staff; it needs community.paste.moderate
 *       (pastes) or community.comment.moderate (comments and the forum).
 *       Developer-app (app:…), module (mod:…) and agent (agent:…) tokens act only for the person in their
 *       on_behalf_of claim: X-OV-Subject naming anyone else is refused, and sandbox tokens are too.
 *       With X-OV-Origin: agent the write is the person's own, labelled with the agent that made it
 *       (viewer.agent { by, name, scope }). An agent token (agent:…) is always taken so, header or not:
 *       its name and still-held grants are read back from the Network on every request, so a revoked agent
 *       or grant is refused here. A delegated person token (typ 'delegated', the SDK's typed pattern)
 *       presented as a Bearer arrives as the person with viewer.agent set too; its scope decides read-only
 *       or write (a read-only one is refused on every unsafe method), and it is never a browser session.
 *
 * Identity never comes from a request body or query. A request that presents a service token is
 * judged on that token alone: a bad one is refused, never downgraded to anonymous.
 */
const contracts = require('openvibe-contracts');
const { extractToken, claimsToUser, decodeJwtPayload } = require('../auth/routes');
const { checkCapability } = require('./capabilities');

const { ids, capabilities, http } = contracts;
const { verifyServiceToken } = require('openvibe-sdk/auth');
const { staff: staffMap } = require('openvibe-contracts');
// The roles that hold staff moderation today (kept for callers; gates ask staffMap.can instead).
const STAFF_ROLES = new Set(['admin', 'global_mod']);
const PRINCIPAL_SUB = /^(svc|app|mod|agent):/;
const AUDIENCE = 'openvibe.community';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

class ViewerError extends Error {
    constructor(status, code, detail) { super(detail); this.status = status; this.code = code; }
}

const ANONYMOUS = Object.freeze({ kind: 'anonymous', subject: null, staff: false, origin: 'user' });

function isActingSubject(v) {
    return typeof v === 'string' && (ids.isSubjectId('user', v) || ids.isSubjectId('guest', v));
}

/** First-party service principals by the name people know them at. */
const SERVICE_NAMES = { live: 'Live', codes: 'Codes', actor: 'Actor', dot: 'the dot', ai: 'AI', community: 'Community', media: 'Media', chat: 'Chat', network: 'Network', connect: 'Connect', events: 'Events' };

/**
 * The name a write is labelled with: the minter's own words when the token carries them (act.name), else
 * the acting principal said plainly. The id beside it (viewer.agent.by) is the part the token proves.
 */
function agentName(by, claimed) {
    const name = String(claimed || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (name) return name;
    const sub = String(by || '');
    if (sub.startsWith('svc:')) {
        const id = sub.slice(4);
        return SERVICE_NAMES[id] || id.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    }
    if (sub.startsWith('app:')) return 'an app';
    if (sub.startsWith('mod:')) return 'a module';
    if (sub.startsWith('agent:')) return 'an agent';
    if (sub.startsWith('ck_')) return 'an app key';
    return 'an agent';
}

/** Does this viewer's service token grant the capability? (Browsers and anonymous: never.) */
function hasCap(viewer, capabilityId) {
    return !!(viewer && viewer.kind === 'service' && capabilities.check(viewer.claims, capabilityId).allowed);
}

function createViewerResolver({ auth, config, network, revocations = null }) {
    async function fromServiceToken(req, token) {
        // openvibe-sdk/auth: the pinned contracts rules with the key the token's kid names.
        const r = await verifyServiceToken(token, { ...auth.keys.verifyOptions, issuer: config.networkUrl, audience: AUDIENCE, contracts });
        if (!r.ok && r.code === 'token.unavailable') throw new ViewerError(503, 'identity.unavailable', 'the Network signing key is not loaded yet');
        if (!r.ok) throw new ViewerError(401, r.code, r.reason);
        const claims = r.claims;
        // Developer apps (app:…) and modules (mod:…) are third parties: they act only for the person
        // who authorized them (the token's on_behalf_of), never for whoever X-OV-Subject names.
        // Only first-party service principals (svc:…) are trusted to name the acting subject.
        const firstParty = claims.actor_type === 'service' && String(claims.sub).startsWith('svc:');
        if (!firstParty && claims.env !== undefined && claims.env !== 'production') {
            throw new ViewerError(401, 'token.sandbox_refused', 'sandbox tokens are not accepted by openvibe.community');
        }

        const originHeader = req.get('x-ov-origin');
        if (originHeader && originHeader !== 'ai' && originHeader !== 'user' && originHeader !== 'agent') throw new ViewerError(400, 'request.invalid_origin', 'X-OV-Origin must be "ai", "user" or "agent"');
        // An agent token (agent:…) is an agent whatever the header says: its writes are always the person's with
        // "via <agent>" beside them, and its Network status and grants are always read back below, so leaving
        // X-OV-Origin off (or saying 'user' or 'ai') neither drops the label nor slips past a revoke.
        const agentToken = String(claims.sub).startsWith('agent:');
        const origin = agentToken ? 'agent' : originHeader === 'ai' ? 'ai' : originHeader === 'agent' ? 'agent' : 'user';

        const subjectHeader = req.get('x-ov-subject');
        let subject = null;
        if (subjectHeader) {
            if (!isActingSubject(subjectHeader)) throw new ViewerError(400, 'subject.invalid', 'X-OV-Subject must be a usr_… or gst_… subject id');
            if (!firstParty && subjectHeader !== claims.on_behalf_of) {
                throw new ViewerError(403, 'subject.not_delegated', 'an app acts only for the person who authorized it (on_behalf_of)');
            }
            // AI output is never attributed to a person, even if the caller also names one. An agent
            // writing for its person (origin 'agent') is attributed to that person, with the label beside it.
            subject = origin === 'ai' ? null : subjectHeader;
        } else if (!firstParty && ids.isSubjectId('user', claims.on_behalf_of)) {
            subject = origin === 'ai' ? null : claims.on_behalf_of;
        }

        let sourceRef = null;
        const refHeader = req.get('x-ov-source-ref');
        if (refHeader) {
            try { sourceRef = JSON.parse(refHeader); } catch { sourceRef = undefined; }
            if (!sourceRef || !contracts.validate('common.entity-ref@1', sourceRef).valid) {
                throw new ViewerError(400, 'request.invalid_source_ref', 'X-OV-Source-Ref must be a JSON EntityRef {service, type, id}');
            }
        }

        // `staff` is paste staff (community.paste.moderate). `vouchesStaff` records the header for
        // discussions, where it counts together with community.comment.moderate
        // (identity/capabilities.js discussionStaff). Either grant makes the header acceptable.
        let staff = false, vouchesStaff = false;
        if (req.get('x-ov-staff') === '1') {
            const c = capabilities.check(claims, 'community.paste.moderate');
            if (!c.allowed && !checkCapability(claims, 'community.comment.moderate').allowed) {
                throw new ViewerError(403, c.code, 'X-OV-Staff needs community.paste.moderate or community.comment.moderate');
            }
            staff = c.allowed;
            vouchesStaff = true;
        }
        // An agent posting for its person: the post is the person's, labelled with who made it. An agent
        // token's name and still-held grants come back from the Network now, so revoking the agent (or one
        // of its grants) at the account stops its posts at once, token unexpired or not.
        let agent = null;
        if (origin === 'agent') {
            if (!subject) throw new ViewerError(400, 'request.agent_no_subject', 'X-OV-Origin: agent needs the person it posts for (X-OV-Subject, or the token\'s on_behalf_of)');
            agent = { by: String(claims.sub), name: agentName(claims.sub, claims.act && claims.act.name), scope: 'write' };
            if (agentToken) {
                if (!network || typeof network.agentView !== 'function') throw new ViewerError(503, 'identity.unavailable', 'the Network agent read is not available');
                let view;
                try { view = await network.agentView(String(claims.sub).slice('agent:'.length)); }
                catch { throw new ViewerError(503, 'identity.unavailable', 'the Network agent read did not answer'); }
                const mine = (view && view.agent && view.agent.owner && view.agent.owner.id) || null;
                const held = new Set(((view && view.grants) || [])
                    .filter((g) => (g.effective_mode ? g.effective_mode === 'auto' : g.mode === 'auto'))
                    .map((g) => g.capability));
                const revoked = !view || !view.agent || view.agent.status !== 'active' || (mine && mine !== subject)
                    || (claims.cap || []).some((c) => !held.has(c));
                if (revoked) throw new ViewerError(403, 'agent.revoked', 'this agent may no longer post for this person');
                if (view.agent.name) agent.name = agentName(agent.by, view.agent.name);
            }
        }
        return { kind: 'service', service: claims.sub, claims, subject, origin, sourceRef, staff, vouchesStaff, agent };
    }

    async function fromUserToken(token) {
        const claims = await auth.verify(token);
        if (!claims || (typeof claims.sub === 'string' && PRINCIPAL_SUB.test(claims.sub))) return null;
        // Issued before Network's cutoff for this person (signed out everywhere, password changed, banned).
        if (revocations && revocations.isRevoked(claims)) return null;
        // Every Network user token carries subject_id (since Wave 1, 2026-09-22; access tokens live 7 days), so one
        // without it is no usable identity: the caller is anonymous, as with an expired token. (The lookup of a
        // pre-subject Network id went with compatibility register C-15.)
        const subject = ids.isSubjectId('user', claims.subject_id) ? claims.subject_id : null;
        if (!subject) return null;
        if (network) { try { await network.rememberClaims(subject, claims); } catch { /* display cache only */ } }
        const user = claimsToUser(claims);
        // Staff powers come from the contracts staff map (ADR-022): the role, or Network's issued staff_caps.
        const staff = staffMap.can(claims, 'staff.moderation.pastes');
        const discussionStaff = staffMap.can(claims, 'staff.moderation.discussions');
        return { kind: 'user', subject, staff, discussionStaff, origin: 'user', user, token };
    }

    /**
     * A delegated person token as a Bearer: the person, never staff, with viewer.agent saying who acts
     * for them and whether the token allows writes. Only ever taken from the Authorization header —
     * a delegated token in a session cookie is no session (the SDK's rule, kept here too).
     */
    async function fromDelegated(token) {
        if (!auth || typeof auth.verifyDelegated !== 'function') return null;
        const claims = await auth.verifyDelegated(token);
        if (!claims) return null;
        if (revocations && revocations.isRevoked(claims)) return null;
        const subject = ids.isSubjectId('user', claims.subject_id) ? claims.subject_id : null;
        if (!subject) return null;
        const by = String((claims.delegated && claims.delegated.by) || (claims.act && claims.act.sub) || '');
        if (!by) return null;
        const user = claimsToUser(claims);
        return { kind: 'user', subject, staff: false, discussionStaff: false, origin: 'agent', user, token,
            agent: { by, name: agentName(by, claims.act && claims.act.name), scope: claims.delegated.scope, via: 'delegated' } };
    }

    /**
     * Resolve the caller. opts.services=false (server-rendered pages) treats a service token as
     * no identity at all: pages are for browsers.
     */
    async function resolve(req, opts = {}) {
        const viewer = await resolveCaller(req, opts);
        // An agent given read access only (a delegated token with scope 'read') writes nothing, anywhere: every
        // unsafe method is refused here, before any route, so no edit, delete, vote, reaction, upload or paste
        // depends on its own check. Anything but an explicit 'write' counts as read-only.
        if (viewer.agent && viewer.agent.scope !== 'write' && !SAFE_METHODS.has(String(req.method || 'GET').toUpperCase())) {
            throw new ViewerError(403, 'agent.read_only', 'This agent was given read access only');
        }
        return viewer;
    }

    async function resolveCaller(req, opts) {
        const header = String(req.headers.authorization || '');
        if (header.startsWith('Bearer ')) {
            const token = header.slice(7).trim();
            const payload = decodeJwtPayload(token);
            if (payload && payload.typ === 'delegated') {
                if (opts.services === false) return ANONYMOUS;
                return (await fromDelegated(token)) || ANONYMOUS;
            }
            if (payload && typeof payload.sub === 'string' && PRINCIPAL_SUB.test(payload.sub)) {
                if (opts.services === false) return ANONYMOUS;
                return await fromServiceToken(req, token);
            }
        }
        const token = extractToken(req);
        if (!token) return ANONYMOUS;
        return (await fromUserToken(token)) || ANONYMOUS;
    }

    /** Express middleware: sets req.viewer (and req.user/req.token for the page renderers). */
    function middleware(opts = {}) {
        return async (req, res, next) => {
            try {
                req.viewer = await resolve(req, opts);
                if (req.viewer.kind === 'user') { req.user = req.viewer.user; req.token = req.viewer.token; }
                next();
            } catch (err) {
                if (!(err instanceof ViewerError)) return next(err);
                http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
            }
        };
    }

    return { resolve, middleware };
}

module.exports = { createViewerResolver, hasCap, isActingSubject, agentName, ANONYMOUS, STAFF_ROLES, ViewerError };
