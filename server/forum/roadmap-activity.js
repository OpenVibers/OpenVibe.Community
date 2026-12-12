'use strict';

/**
 * What last shipped for a roadmap item (12-12, the owner on Community's home: the roadmap "never gets updated … not used
 * properly, also improve how the system works"). Each item in docs/roadmap/public.json names the sites it touches
 * (`services`); the newest real change those sites shipped (the network's changelog, pin bumps and housekeeping left
 * out) is the item's latest step: its words and its time on the home's shelf, so an item that is being worked on shows
 * it, and one that is not shows that too. Read through the Network's own address, cached ten minutes per site; a site
 * that does not answer leaves the item as it was.
 */
const fs = require('fs');
const path = require('path');
const { isHousekeeping } = require('openvibe-shared/shipped');

const FILE = path.join(__dirname, '..', '..', 'docs', 'roadmap', 'public.json');
const TTL_MS = 10 * 60 * 1000;
const SERVICE = /^[a-z0-9][a-z0-9-]{0,31}$/;

let byKey = null;
/** The sites a roadmap item touches, from the file (the threads keep only its words). */
function servicesOf(key, { file = FILE } = {}) {
    if (!byKey) {
        byKey = new Map();
        try {
            const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
            for (const it of (doc && doc.items) || []) {
                if (it && it.key && Array.isArray(it.services)) byKey.set(it.key, it.services.filter((s) => SERVICE.test(String(s))).slice(0, 8));
            }
        } catch { /* no file: no activity */ }
    }
    return byKey.get(key) || [];
}

const cache = new Map();   // service -> { at, entries }
async function entriesOf(service, { base, fetchImpl, now }) {
    const hit = cache.get(service);
    if (hit && now - hit.at < TTL_MS) return hit.entries;
    let entries = hit ? hit.entries : [];
    try {
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
        const res = await fetchImpl(`${base}/api/v1/changelog?service=${encodeURIComponent(service)}&limit=30`, { headers: { accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined });
        if (timer) clearTimeout(timer);
        if (res.ok) {
            const body = await res.json();
            entries = ((body && body.entries) || []).filter((e) => e && e.deployed_at && !isHousekeeping(e));
        }
    } catch { /* keep what we had */ }
    cache.set(service, { at: now, entries });
    return entries;
}

/** The newest real change across an item's sites → { at, text, service, url } or null. */
async function latestFor(key, { base, fetchImpl = globalThis.fetch, now = Date.now(), file } = {}) {
    const services = servicesOf(key, { file });
    if (!services.length || !base || typeof fetchImpl !== 'function') return null;
    let best = null;
    for (const list of await Promise.all(services.map((s) => entriesOf(s, { base, fetchImpl, now })))) {
        for (const e of list) {
            const at = Date.parse(e.deployed_at);
            if (Number.isFinite(at) && (!best || at > best.at)) best = { at, e };
        }
    }
    if (!best) return null;
    const text = String(best.e.plain || best.e.subject || '').replace(/\s*\(#\d+\)\s*$/, '').replace(/\s+/g, ' ').trim();
    return { at: new Date(best.at).toISOString(), text, service: best.e.service, url: /^https:\/\//.test(best.e.url || '') ? best.e.url : null };
}

/** Each item with its latest step (item.latest), the ones being built first, then by their newest step. */
async function withActivity(items, opts) {
    const out = await Promise.all((items || []).map(async (t) => ({ ...t, latest: t.external_key ? await latestFor(t.external_key, opts).catch(() => null) : null })));
    const rank = (t) => (t.status === 'in_progress' ? 0 : t.status === 'planned' ? 1 : 2);
    const time = (t) => (t.latest ? Date.parse(t.latest.at) : Date.parse(String(t.last_activity_at || '').replace(' ', 'T') + (String(t.last_activity_at || '').includes('Z') ? '' : 'Z')) || 0);
    return out.sort((a, b) => rank(a) - rank(b) || time(b) - time(a));
}

function _reset() { byKey = null; cache.clear(); }

module.exports = { servicesOf, latestFor, withActivity, _reset, TTL_MS };
