'use strict';

/**
 * "Use my public posts for AI training" (OpenVibe.Network) on Community, read with openvibe-sdk/ai-training.
 *
 * Off by default: COMMUNITY_AI_TRAINING=1 turns it on (config.aiTraining.enabled). Off, nothing changes: pages pass no
 * `train` and keep the site's default. On, Community asks Network (POST /internal/ai-training/check, a service token
 * for openvibe.network holding network.ai_training.read) and keeps the newest answer per person, from that check or
 * from network.ai_training.changed (server/pulse/consumer.js). Every doubt is a no: a person Network did not answer
 * for, a guest, a lookup that failed.
 *
 *   a thread page   noai, noimageai (robots meta and X-Robots-Tag) when anyone whose words stand on that page said no
 *                   (server/forum/routes.js); it stays public, indexable and in the sitemap
 *   the thread JSON  the same answer as an X-Robots-Tag on GET /api/v1/spaces/:space/threads/:slug (server/forum/api.js)
 *   the feeds        X-Robots-Tag noai, noimageai on /forum/feed.xml, /forum/:space/feed.xml, a thread's feed.xml
 *                   (server/forum/routes.js) and /feed.xml, /feed.atom, /feed.json (server/app.js) when anyone whose
 *                   words are in that feed said no
 *   /llms-full.txt  their threads and pastes are left out, asked again right before it is built (server/discovery.js)
 */
const { serviceAuth } = require('openvibe-contracts');
const { createAiTraining } = require('openvibe-sdk/ai-training');
const { noTraining } = require('openvibe-shared/agent-layer');

const EVENT_TYPE = 'network.ai_training.changed';

/** The reader, or null while the switch is off. */
function createCommunityAiTraining({ config, fetchImpl = globalThis.fetch, log = console } = {}) {
    if (!config || !config.aiTraining || !config.aiTraining.enabled) return null;
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'network.ai_training.read',
        fetchImpl,
    });
    return createAiTraining({ networkUrl: config.networkInternalUrl, token: () => tokens.getToken(), fetch: fetchImpl, log });
}

/**
 * The page's word for openvibe-shared (shell.page / seo.headTags `train`): {} with no reader (the default stays),
 * { train: true } when everybody whose words are on the page said yes, { train: false } otherwise. `who` is an async
 * function naming them; a failure there, or in the reader, is a no, never "nobody".
 */
async function pageTraining(reader, who) {
    return (await readTraining(reader, who))();
}

/**
 * pageTraining in two steps, for a page that still has a lookup to make after the answers are read (a thread page's
 * achievement check, which must stay its last word on whether the page is shown): it names the people and asks the
 * reader now, and → a function that, called right before rendering, gives the signal without asking again, with every
 * newer answer the reader learned meanwhile (a network.ai_training.changed event, by its revision) applied. It only
 * narrows: a newer no makes it a no, a newer yes after a no changes nothing.
 */
async function readTraining(reader, who) {
    if (!reader) return () => ({});
    let people;
    try {
        people = [...new Set((await who()).filter((s) => typeof s === 'string' && s))];
        if (!people.length) return () => ({ train: true });
        if ((await reader.filter(people)).length !== people.length) return () => ({ train: false });
    } catch {
        return () => ({ train: false });
    }
    return () => {
        if (typeof reader.known !== 'function') return { train: true };
        try {
            return { train: people.every((s) => { const k = reader.known(s); return !!k && k.useForTraining === true; }) };
        } catch {
            return { train: false };
        }
    };
}

/**
 * pageTraining for a response with no robots meta (a feed, the JSON API): on a no, X-Robots-Tag gets noai, noimageai
 * beside whatever it already says. Call it right before sending, so the newest answer is the one used. → the signal.
 */
async function sendTraining(res, reader, who) {
    const signal = await pageTraining(reader, who);
    if (signal.train === false) noTraining(res);
    return signal;
}

/**
 * For a dataset build (/llms-full.txt): → (subject) => may this person's words go in? Asked with { refresh: true }
 * right before. With no reader everybody may (the default); a row nobody owns (AI, system) may.
 */
async function datasetFilter(reader, subjects) {
    if (!reader) return () => true;
    const people = [...new Set((subjects || []).filter((s) => typeof s === 'string' && s))];
    const allowed = new Set(people.length ? await reader.filter(people, { refresh: true }) : []);
    return (subject) => !subject || allowed.has(subject);
}

module.exports = { createCommunityAiTraining, pageTraining, readTraining, sendTraining, datasetFilter, EVENT_TYPE };
