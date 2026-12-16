'use strict';
/**
 * The refs Community's views live under in OpenVibe.Media's view store (views plan step 5, Task 21, 12-16):
 * `community:paste:<slug>`, `community:thread:<id>`, `community:post:<id>`. `site` is `community`; `creator` is
 * the owner's canonical subject when known, so the owner's own real numbers can be read.
 */
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

const pasteRef = (p) => ({ service: 'community', kind: 'paste', id: String(p.slug) });
const threadRef = (t) => ({ service: 'community', kind: 'thread', id: String(t.id) });
const postRef = (p) => ({ service: 'community', kind: 'post', id: String(p.id) });

function refKey(ref) {
    return `${ref.service}:${ref.kind}:${ref.id}`;
}

function openRefFor(ref, owner) {
    const out = { ...ref, site: 'community' };
    if (typeof owner === 'string' && SUBJECT_RE.test(owner)) out.creator = owner;
    return out;
}

module.exports = { SUBJECT_RE, pasteRef, threadRef, postRef, refKey, openRefFor };
