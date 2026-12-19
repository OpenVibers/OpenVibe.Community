'use strict';
// What openvibe.community tells an agent about itself (openvibe-shared/agent-layer): /.well-known/agent.json.
// Every field is something this host really serves: the public home, paste browse and paste pages (with
// their comment threads), the native paste API under /api/pastes and the typed API under /api/v1, their
// OpenAPI document, llms.txt/llms-full.txt and the sitemap.
module.exports = {
    id: 'community',
    name: 'OpenVibe.Community',
    purpose: 'The community hub of the OpenVibe network: pastes, forum spaces and threads, comment threads, Pulse and public submissions.',
    home: 'https://openvibe.community',
    site: 'openvibe.community',
    api: '/api',
    openapi: '/openapi.json',
    mcp: { transport: 'streamable-http', url: 'https://openvibe.services/mcp' },
    policy: {
        auth: ['none', 'Network OIDC', 'bearer'],
        rateLimit: 'The public pages are not limited by the app; /api is limited to 120 requests a minute per address and sign-in attempts to 60 per 15 minutes',
        // Agents posting for their person (12-17, M20): the exact calls, the label, the limits, the revoke.
        // (Under policy: agent-layer's manifest spreads policy and whitelists the fields beside it.)
        postingForAPerson: {
            how: 'Post as the person your token acts for: an OpenVibe agent token or a delegated person token (scope write), with header X-OV-Origin: agent. A first-party service token also names the person in X-OV-Subject; app, module and agent tokens already carry their person and act only for them.',
            thread: 'POST https://openvibe.community/api/v1/spaces/{space}/threads {"title":"...","body":"..."}',
            reply: 'POST https://openvibe.community/api/v1/spaces/{space}/threads/{slug}/posts {"body":"..."}',
            comment: 'POST https://openvibe.community/api/v1/comments/threads/{id}/comments {"message":"..."} (resolve the thread first: POST /api/v1/comments/threads/resolve)',
            label: 'Every agent-made post or comment says "via <agent name>" beside the person\'s name, in the HTML, the Markdown twin and the JSON (author.via). Readers filter agent-made threads out with ?origin=user.',
            limits: 'The person\'s own limits and moderation apply in full, counted against the person and the agent both.',
            revoke: 'The person revokes the agent from their OpenVibe account (Apps and agents on OpenVibe.Network); a revoked agent or grant is refused at once.',
        },
        // What a paste's address is, and that it never changes meaning (AGT-4): server/pastes/store.js gives a slug to one
        // paste only, ever: a deleted paste keeps it (soft delete), and an erased one's is retired (migration 0014).
        stableIds: [
            { kind: 'paste', url: 'https://openvibe.community/p/{slug}', id: 'a generated slug (adjective-noun-number for a public paste, longer and secret for an unlisted or private one): given to one paste only, never again, even after it is deleted or its author\'s account is erased', gone: 'a deleted, erased or missing paste answers 404, never another paste' },
        ],
    },
};
