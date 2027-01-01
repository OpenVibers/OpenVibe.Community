'use strict';
/**
 * /search: Community's threads and pastes, found by OpenVibe.Search (server/search/query.js). Useful
 * without JavaScript; never indexed. When Search does not answer, the page says so and offers the
 * paste filter, which works without it.
 */
const { renderPage } = require('./layout');
const { escapeHtml: esc } = require('./highlight');
const kit = require('openvibe-shared/kit');
const { viewAttrs, viewCount } = require('./view-attrs');

// Search escapes the text and adds only <mark>; keep exactly that, whatever arrives.
const snippet = (html) => esc(String(html || '')).replace(/&lt;(\/?)mark&gt;/g, '<$1mark>');
const pathOf = (url) => { try { const u = new URL(url); return u.pathname + u.search; } catch { return '#'; } };

function resultItem(r, publicSlugs = null, publicThreads = null) {
    const f = r.facets || {};
    const kind = r.type === 'thread'
        ? `<span class="badge"><i class="ovg-fill" data-ov-icon="chat" aria-hidden="true"></i> Thread${f.space ? ` in ${esc(f.space)}` : ''}</span>`
        : `<span class="badge"><i class="ovg-fill" data-ov-icon="${f.kind === 'screenshot' ? 'image' : 'code'}" aria-hidden="true"></i> ${f.kind === 'screenshot' ? 'Screenshot' : 'Paste'}${f.syntax && f.syntax !== 'text' ? ` · ${esc(f.syntax)}` : ''}</span>`;
    const when = r.updated_at || r.published_at;
    // A paste hit's document id is its slug unless the slug could not be one (paste_<n>), when its ref is not known
    // here. Search held it as public, but it learns of a change of audience a moment later, and the slug of a paste
    // that is no longer public is its key: the ref is written only for a slug the route found public now
    // (publicSlugs, pastes/store.js publicNow); without that answer, none. A thread also needs an explicit
    // non-adult document flag and a current local public count decision. Old documents and unknown answers count nothing.
    const id = String(r.id || '');
    const pasteSlug = r.type === 'paste' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) && !/^paste_\d+$/.test(id)
        && publicSlugs instanceof Set && publicSlugs.has(id) ? id : null;
    const threadId = r.type === 'thread' && f.adults_only === false && /^[1-9]\d{0,18}$/.test(id)
        && publicThreads instanceof Set && publicThreads.has(id) ? id : null;
    const refKind = r.type === 'thread' ? 'thread' : 'paste';
    const refId = threadId || pasteSlug;
    const counted = !!refId;
    return `<li class="search-hit"${viewAttrs(refKind, refId, null, counted)}>
  <a class="search-title" href="${esc(pathOf(r.canonical_url))}">${esc(r.title || 'Untitled')}</a>
  <div class="search-meta">${kind}${r.authorship === 'ai_generated' ? ' <span class="badge">AI</span>' : ''}${viewCount(refKind, refId, null, counted)}${when ? ` <time datetime="${esc(when)}">${esc(String(when).slice(0, 10))}</time>` : ''}</div>
  <p class="search-snippet">${r.snippet_html ? snippet(r.snippet_html) : esc(r.summary || '')}</p>
</li>`;
}

function searchPage({ q = '', type = '', results = [], nextCursor = null, unavailable = false, publicSlugs = null, publicThreads = null }) {
    const opt = (v, label) => `<option value="${v}"${type === v ? ' selected' : ''}>${label}</option>`;
    const more = nextCursor ? `<nav class="pager"><a class="btn" href="/search?${new URLSearchParams({ q, ...(type ? { type } : {}), cursor: nextCursor })}">More results</a></nav>` : '';
    let section;
    if (unavailable) section = kit.empty({ icon: 'search', title: 'Search is not answering', text: 'OpenVibe.Search is not answering right now. Try again in a minute, or filter pastes instead.', action: q ? { href: `/pastes?q=${encodeURIComponent(q)}`, label: 'Filter pastes', icon: 'search' } : { href: '/pastes', label: 'Browse pastes', icon: 'grid' } });
    else if (!q) section = kit.empty({ icon: 'search', title: 'Search Community', text: 'Search every public thread and paste on OpenVibe.Community.', action: { href: '/forum', label: 'Browse the forum', icon: 'chat' } });
    else if (!results.length) section = kit.empty({ icon: 'search', title: 'Nothing matches', text: `Nothing public matches “${q}”.`, action: { href: `https://search.openvibe.network/?q=${encodeURIComponent(q)}`, label: 'Search the whole network', icon: 'search' } });
    else section = `<ol class="search-results">${results.map((r) => resultItem(r, publicSlugs, publicThreads)).join('\n')}</ol>${more}`;
    const body = `
<header class="page-head">
  <h1>Search</h1>
  <p class="muted">Threads and pastes${q ? ` matching “${esc(q)}”` : ''}. <a href="https://search.openvibe.network/?q=${encodeURIComponent(q)}">Search the whole OpenVibe network</a></p>
</header>
<form class="filters" method="get" action="/search" role="search">
  <label class="search"><i class="ovg-fill" data-ov-icon="search" aria-hidden="true"></i><input type="search" name="q" value="${esc(q)}" placeholder="Search threads and pastes" aria-label="Search threads and pastes" maxlength="200" autofocus></label>
  <label>Show <select name="type">${opt('', 'Everything')}${opt('thread', 'Threads')}${opt('paste', 'Pastes')}</select></label>
  <button class="btn" type="submit">Search</button>
</form>
<section id="results">${section}</section>`;
    return renderPage({
        title: q ? `Search: ${q}` : 'Search Pastes & Forum Threads',
        description: 'Search every public paste, code snippet and forum thread on OpenVibe.Community.',
        canonicalPath: '/search',
        robots: 'noindex,follow',
        active: 'search',
        styles: ['kit.css'],
        body,
    });
}

module.exports = { searchPage, resultItem };
