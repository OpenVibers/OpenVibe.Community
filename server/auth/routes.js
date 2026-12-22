'use strict';

// ═══════════════════════════════════════════════════════════════
// openvibe.community — sign-in with OpenVibe.Network, through
// openvibe-sdk/sso (createSsoClient).
//
// The identity provider is OpenVibe.Network (https://openvibe.network).
// This site is registered there as OAuth client `community`, redirect
// https://openvibe.community/auth/callback.
//
//   GET  /auth/login     → redirect to Network /oauth/authorize with state and PKCE (S256)
//                          ?silent=1 adds prompt=none (one quiet round trip; a
//                          signed-out browser comes straight back with
//                          error=login_required and lands on next + ?sso=none)
//                          ?next=…  same-site path or an https://openvibe.network/…
//                          URL (sign-in-everywhere chains)
//                          A silent login whose ov_token already verifies skips the
//                          Network round trip and 302s straight to next.
//   GET  /auth/callback  → server-side code exchange with the PKCE verifier, set cookies
//   POST /auth/fedcm     → browser-native FedCM: the navbar posts the Network's
//                          assertion JWT + the nonce it minted; we check the nonce,
//                          swap the assertion for tokens (jwt-bearer grant), set the
//                          same cookies as the callback
//   GET  /auth/logout    → clear cookies (+ best-effort refresh revoke), hint=guest
//   GET  /auth/me        → offline-verify ov_token, return profile ({ user: null } for a guest)
//   POST /auth/refresh   → rotate tokens via refresh_token grant
//   GET  /auth/health    → does the Network accept this site's OAuth client? (503 when it refuses it)
//
// The routes, the state comparison (constant time), the PKCE verifier and the
// failure pages are openvibe-sdk/sso's; this module only supplies the site's
// OAuth client, cookies and the two places where Community's contract differs
// (see below). Moving here keeps everyone signed in: the cookie names are the
// ones this site already used.
//
// Cookies (all host-only — openvibe.community has no subdomains):
//   ov_token     — access JWT, SameSite=Lax, Secure, JS-readable (navbar.js reads it)
//   ov_refresh   — opaque refresh token, httpOnly, Path=/auth
//   ov_sso_hint  — 'account' after a sign-in, 'guest' after a sign-out; 1 year,
//                  JS-readable. navbar.js only attempts a silent login when it says
//                  'account', so signed-out visitors never get bounced.
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const { OpenVibeAuthClient } = require('openvibe-shared/auth-client');
const { createNetworkKeys, verifyUserToken } = require('openvibe-sdk/auth');
const {
    createSsoClient, claimsToUser, decodeJwtPayload, fedcmNonceMatches, sanitizeNext, withParam,
} = require('openvibe-sdk/sso');
const cache = require('openvibe-shared/cache-policy');

/**
 * Create the auth client shared by the whole app: OAuth through OpenVibeAuthClient, and OFFLINE session verification
 * with openvibe-sdk/auth verifyUserToken against Network's keys (createNetworkKeys: the JWKS, retried every 30 s until
 * it loads, refreshed every 15 minutes, a rotation followed on an unknown kid). A typed token (a FedCM assertion, a
 * realtime ticket, an export token) or a service principal is never a session here.
 *
 *   auth.client        the OAuth client (unused by the sign-in routes, which use openvibe-sdk/sso)
 *   auth.keys          Network's keys (keys.verifyOptions for the other verifiers, keys.loaded() for readiness)
 *   auth.ensureKey()   the keys once loaded (fetching once if they are not), else null
 *   auth.verify(token) claims | null
 */
function createAuthClient(config) {
    const client = new OpenVibeAuthClient({
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        redirectUri: config.oauth.redirectUri,
        publicKey: null, // sessions are verified below, never by this client
        authBase: config.networkUrl,
        internalBase: config.networkInternalUrl,
    });
    const keys = createNetworkKeys({ network: config.networkInternalUrl || config.networkUrl, log: console });

    async function ensureKey() {
        if (!keys.loaded()) await keys.refresh();
        return keys.loaded() ? keys : null;
    }

    /** Offline JWT verification. Returns decoded claims or null. */
    async function verify(token) {
        if (!token) return null;
        try {
            return await verifyUserToken(String(token), { ...keys.verifyOptions, issuer: config.networkUrl });
        } catch {
            return null;
        }
    }

    /**
     * A delegated person token (openvibe-sdk/auth/delegated: typ 'delegated', the person allowing an agent
     * at named services for minutes) — only where the token names 'community' in svc. Sessions never take
     * this path: server/identity/viewer.js asks for it only on an Authorization Bearer, never a cookie.
     */
    async function verifyDelegated(token) {
        if (!token) return null;
        try {
            return await verifyUserToken(String(token), { ...keys.verifyOptions, issuer: config.networkUrl, delegated: { service: 'community' } });
        } catch {
            return null;
        }
    }

    // Load the keys now and keep them fresh (non-fatal if the Network is down; unref'd timers).
    keys.start().catch(() => {});

    return { client, keys, ensureKey, verify, verifyDelegated };
}

/** Token from Authorization header or the ov_token cookie. */
function extractToken(req) {
    const h = req.headers.authorization;
    if (h && h.startsWith('Bearer ')) return h.slice(7);
    return req.cookies?.['ov_token'] || null;
}

function createAuthRoutes(config, auth) {
    const sso = createSsoClient({
        site: 'community',
        siteName: 'OpenVibe.Community',
        baseUrl: config.baseUrl,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        networkUrl: config.networkUrl,
        networkInternalUrl: config.networkInternalUrl,
        issuer: config.networkUrl,
        redirectUri: config.oauth.redirectUri,
        scope: config.oauth.scope,
        secureCookies: config.cookies.secure,
        log: console,
    });

    const router = express.Router();

    // GET /auth/me — the shared navbar asks this on every page view. No credential at all (a guest) is
    // signed out, not an error (a 401 logged a console error on each); a credential that is present but
    // invalid or expired still answers 401. Verified offline with the same keys client as the rest of the app.
    router.get('/me', async (req, res) => {
        const token = extractToken(req);
        if (!token) return res.set('Cache-Control', cache.htmlHeaders({ private: true })).json({ user: null });
        const claims = await auth.verify(token);
        if (!claims) return res.status(401).json({ error: 'Invalid or expired token' });
        res.json({ user: claimsToUser(claims), expires_at: claims.exp ? claims.exp * 1000 : null });
    });

    // GET /auth/logout — GET because the shared navbar signs out with a top-level navigation (render/layout.js sets
    // logoutUrl '/auth/logout?next={path}'; navbar.js does `window.location.href = …`), and the Network's "sign out
    // everywhere" is a chain of top-level redirects from openvibe.network (cross-site, but a navigation). What must
    // not end the session is a cross-site subresource: an <img src="/auth/logout">, a frame or a fetch. Browsers
    // label requests with fetch metadata, so those are refused; a client that sends none (an old browser, curl) is
    // let through. The SDK's handler clears the session and revokes the refresh token (best effort).
    router.get('/logout', (req, res, next) => {
        const site = req.get('sec-fetch-site');
        const navigation = req.get('sec-fetch-dest') === 'document';
        if (site && site !== 'same-origin' && site !== 'none' && !navigation) {
            return res.status(403).type('text/plain').send('Sign-out must come from this site.');
        }
        return Promise.resolve(sso.handlers.logout(req, res)).catch(next);
    });

    // /login /callback /fedcm /refresh /health, and the routes this module does not override above.
    router.use(sso.router(express));
    return router;
}

module.exports = {
    createAuthClient, createAuthRoutes,
    extractToken, claimsToUser, decodeJwtPayload, fedcmNonceMatches, sanitizeNext, withParam,
};
