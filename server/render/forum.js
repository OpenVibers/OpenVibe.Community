'use strict';

/**
 * Forum pages — /forum (spaces), /forum/:space (threads), /forum/:space/:slug (a thread), /forum/:space/new.
 * Complete without JavaScript: sorting and pagination are links, replying, voting and the
 * moderator buttons are plain form posts. Every user value is escaped; post bodies are the safe
 * Markdown renderer's output (render/markdown.js).
 */
const ld = require('./jsonld');
const { renderPage } = require('./layout');
const { escapeHtml: esc } = require('./highlight');
const { markdownToText } = require('./markdown');
const labelsUi = require('./labels');
const { timeTag, fmtDate, num, authorHtml, wearName, nameAttr } = require('./pages');
const { RULES: MODERATION_RULES } = require('../forum/moderation');
const { viewAttrs, viewCount, threadCounted, pasteCounted } = require('./view-attrs');
const kit = require('openvibe-shared/kit');
const config = require('../config');
const { versionedScreenshot } = require('../pastes/screenshot-version');

const SORT_LABELS = { hot: 'Hot', new: 'New', top: 'Top' };
const STATUS_LABELS = { open: 'Open', planned: 'Planned', in_progress: 'In progress', done: 'Done', declined: 'Declined', paused: 'Paused' };
const ACTION_LABELS = { lock: 'Locked', unlock: 'Unlocked', pin: 'Pinned', unpin: 'Unpinned', hide: 'Hidden', delete: 'Deleted', status: 'Status changed' };
const ROLE_LABELS = { moderator: 'Moderator', owner: 'Owner', staff: 'Staff', automatic: 'Automatic' };
/** A request's or roadmap item's status, and a thread's category. */
const statusBadge = (t) => (t && t.status ? ` <span class="badge badge-status status-${esc(t.status)}">${esc(STATUS_LABELS[t.status] || t.status)}</span>` : '');
const categoryBadge = (t, space) => (t && t.category ? ` <a class="badge badge-category" href="${esc(spaceHref(space.slug, { category: t.category.slug }))}">${esc(t.category.name)}</a>` : '');
const VIS_LABELS = { members: 'Members only', staff: 'Staff only' };

function who(a) {
    if (!a) return '<span class="author"><span class="avatar avatar-letter" aria-hidden="true">?</span><span>Anonymous</span></span>';
    if (a.is_ai) return `<span class="author">${authorHtml({ display_name: a.display_name }, { link: false })}</span> <span class="badge badge-ai" title="Written by AI, not by a person">AI</span>`;
    if (a.is_system) return `<span class="author">${authorHtml({ display_name: a.display_name }, { link: false })}</span>`;
    if (a.is_relay) return `<span class="author">${authorHtml({ display_name: a.display_name }, { link: false })}</span> <span class="badge badge-relay" title="Written on Discord and relayed here">Discord</span>`;
    // An agent the person authorized wrote this for them: the person's name, with who made it beside it (12-17, M20).
    if (a.via && a.via.name) return `${authorHtml(a)} <span class="badge badge-via" title="Posted by ${esc(a.via.name)} for this person, with their permission">via ${esc(a.via.name)}</span>`;
    return authorHtml(a);
}

function spaceHref(slug, { sort = 'hot', page = 1, category = null, status = null, origin = null } = {}) {
    const q = new URLSearchParams();
    if (category) q.set('category', category);
    if (status) q.set('status', status);
    if (origin) q.set('origin', origin);
    if (sort && sort !== 'hot') q.set('sort', sort);
    if (page > 1) q.set('page', String(page));
    const s = q.toString();
    return `/forum/${encodeURIComponent(slug)}${s ? `?${s}` : ''}`;
}

/** The optional "Rule applied" select and reason box every moderator form carries. `id` keeps its ids unique. */
function moderationFields(id) {
    const suffix = String(id).replace(/[^a-z0-9-]+/gi, '-');
    const label = (r) => r.charAt(0).toUpperCase() + r.slice(1);
    return `<label class="sr-only" for="rule-${suffix}">Rule applied</label><select class="mod-rule" id="rule-${suffix}" name="rule"><option value="">Rule applied…</option>${MODERATION_RULES.map((r) => `<option value="${esc(r)}">${esc(label(r))}</option>`).join('')}</select><label class="sr-only" for="reason-${suffix}">Reason (optional, 280 characters)</label><input class="mod-reason" id="reason-${suffix}" name="reason" maxlength="280" placeholder="Reason (optional)" autocomplete="off">`;
}

/** A post's ⋯ menu: its link, and for a moderator the delete with its rule and reason (2026-11-14: "fixed buttons that look
 *  nice and on hover or mobile aware layout"). */
function postMenu(base, post, canModerate) {
    return `<details class="tool-menu post-menu"><summary class="tool-btn is-quiet" title="More" aria-label="More for this post"><i class="ovg-fill" data-ov-icon="more" aria-hidden="true"></i></summary>
    <div class="menu-pop" role="menu"><a class="menu-act" href="#post-${Number(post.id)}"><i class="ovg-fill" data-ov-icon="link" aria-hidden="true"></i><span>Link to this post</span></a>
    ${canModerate && !post.is_opening ? postModerationForm(base, post) : ''}</div></details>`;
}
/** A moderator's form to remove one post (its opening post removes the thread instead). */
function postModerationForm(base, post) {
    return `<form class="post-mod inline-form" method="post" action="${esc(base)}/post/${Number(post.id)}/delete">${moderationFields(`post-${post.id}`)}<button class="btn btn-sm btn-danger" type="submit"><i class="ovg-fill" data-ov-icon="trash" aria-hidden="true"></i> Delete post</button></form>`;
}

function pager(href, page, pages, labels = ['Newer', 'Older']) {
    if (pages <= 1) return '';
    return `<nav class="pager" aria-label="Pages">
    ${page > 1 ? `<a rel="prev" href="${esc(href(page - 1))}"><i class="ovg-fill" data-ov-icon="back" aria-hidden="true"></i> ${labels[0]}</a>` : '<span></span>'}
    <span class="pager-info">Page ${page} of ${pages}</span>
    ${page < pages ? `<a rel="next" href="${esc(href(page + 1))}">${labels[1]} <i class="ovg-fill" data-ov-icon="chevron" aria-hidden="true"></i></a>` : '<span></span>'}
  </nav>`;
}

const visBadge = (s) => (VIS_LABELS[s.visibility] ? ` <span class="badge badge-vis"><i class="ovg-fill" data-ov-icon="lock" aria-hidden="true"></i> ${esc(VIS_LABELS[s.visibility])}</span>` : '') + vipBadge(s);
/** A members-only (OpenVibe.VIP) space or thread. */
const vipBadge = (x) => (x && x.members_only ? ` <span class="badge badge-vis badge-vip" title="For this creator's OpenVibe.VIP members"><i class="ovg-fill" data-ov-icon="star" aria-hidden="true"></i> VIP members only</span>` : '');
const vipJoin = (mo, label = 'Join on OpenVibe.VIP') => (mo && mo.join_url ? `<a class="btn btn-primary" href="${esc(mo.join_url)}" rel="noopener">${esc(label)}</a>` : '');

// ── /forum ───────────────────────────────────────────────────────
function spacesPage({ spaces }) {
    const list = spaces.length ? `<ul class="space-list">${spaces.map((s) => `
    <li class="space-item">
      <a class="space-link" href="/forum/${esc(s.slug)}"><h2>${esc(s.name)}${visBadge(s)}</h2></a>
      ${s.description ? `<p class="muted">${esc(s.description)}</p>` : ''}
      <p class="small muted">${num(s.thread_count)} ${s.thread_count === 1 ? 'thread' : 'threads'}${s.last_activity_at ? ` · last activity ${timeTag(s.last_activity_at)}` : ''}</p>
    </li>`).join('')}
  </ul>` : kit.empty({ icon: 'chat', title: 'No forums yet', text: 'No forum has been started here yet.', action: { href: '/pulse', label: 'See what is happening', icon: 'live' } });
    const body = `
<header class="page-head">
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <span aria-current="page">Forum</span></nav>
  <h1>Forum</h1>
  <p class="muted">Long-form discussion for the people of OpenVibe. Read without an account; sign in to start a thread or reply. See what is happening across the network on <a href="/pulse">Pulse</a>.</p>
</header>
${list}`;
    return renderPage({
        title: 'Forum',
        description: 'Forums on OpenVibe.Community: general talk, feedback and feature requests, and a showcase of what the people of OpenVibe make.',
        canonicalPath: '/forum',
        active: 'spaces',
        feeds: [{ title: 'OpenVibe.Community — latest threads', href: '/forum/feed.xml' }],
        jsonLd: [ld.breadcrumbLd([{ name: 'Home', url: '/' }, { name: 'Forum', url: '/forum' }])],
        body,
    });
}

// ── /forum/:space ────────────────────────────────────────────────
function threadRow(t, space) {
    const flags = `${t.pinned ? '<i class="ovg-fill" data-ov-icon="tack" title="Pinned" aria-hidden="true"></i><span class="sr-only">Pinned</span> ' : ''}${t.locked ? '<i class="ovg-fill" data-ov-icon="lock" title="Locked" aria-hidden="true"></i><span class="sr-only">Locked</span> ' : ''}`;
    const labels = labelsUi.inForce(t);
    const counted = threadCounted(t, space);
    return `<li class="thread-row${space.votes === false ? ' no-votes' : ''}"${labelsUi.attrs(labels, { owner: t.author && t.author.subject })}${viewAttrs('thread', t.id, t, counted)}>
    ${space.votes === false ? '' : `<span class="thread-score" title="Score">${num(t.score)}</span>`}
    <div class="thread-main">
      <a class="thread-title" href="/forum/${esc(space.slug)}/${esc(t.slug)}">${flags}${esc(t.title)}</a>${statusBadge(t)}${categoryBadge(t, space)}${vipBadge(t)}
      ${labelsUi.chips(labels)}
      <p class="thread-meta">${who(t.author)} <span class="sep">·</span> ${timeTag(t.created_at)} ${viewCount('thread', t.id, t, counted, { before: '<span class="sep">·</span>' })} <span class="sep">·</span> <span class="stat"><i class="ovg-fill" data-ov-icon="chat" aria-hidden="true"></i> ${num(t.reply_count)} ${t.reply_count === 1 ? 'reply' : 'replies'}</span>${t.reply_count ? ` <span class="sep">·</span> active ${timeTag(t.last_activity_at)}` : ''}</p>
    </div>
  </li>`;
}

/**
 * The space's chat room on OpenVibe.Chat (a link), and for the space's owner or staff the no-JS forms to
 * attach one (by address or link) or detach it. Empty when there is none and the viewer cannot attach.
 */
function chatRoomBox(space, { canManage = false, error = null } = {}) {
    const r = space.chat_room;
    if (!r && !canManage) return '';
    const kind = r ? ({ call: 'Call room', system: 'Announcements' }[r.kind] || 'Chat room') : '';
    const link = r ? `<p><a class="btn" href="${esc(r.url)}" rel="noopener"><i class="ovg-fill" data-ov-icon="chat" aria-hidden="true"></i> ${esc(r.name)}</a> <span class="muted small">${kind} on OpenVibe.Chat${r.visibility === 'private' ? ' · members only' : ''}</span></p>` : '';
    const manage = canManage ? `<details class="space-settings"${error ? ' open' : ''}><summary>${r ? 'Change or detach the chat room' : 'Attach a chat room'}</summary>
  ${error ? `<p class="alert alert-error" role="alert">${esc(error)}</p>` : ''}
  <form class="paste-form" method="post" action="/forum/${esc(space.slug)}/chat-room">
    <label class="field"><span>Room address or link (you must own the room on OpenVibe.Chat)</span><input name="room" required maxlength="300" placeholder="night-owls or https://openvibe.chat/r/night-owls" value="${r ? esc(r.slug) : ''}"></label>
    <div class="form-actions"><button class="btn btn-primary" type="submit">${r ? 'Attach this room instead' : 'Attach'}</button></div>
  </form>
  ${r ? `<form class="inline-form" method="post" action="/forum/${esc(space.slug)}/chat-room/detach"><button class="btn btn-sm btn-ghost" type="submit">Detach the chat room</button></form>` : ''}
</details>` : '';
    return `<section class="chat-room" id="chat-room" aria-labelledby="chat-room-h"><h2 class="h3" id="chat-room-h">Chat room</h2>${link}${manage}</section>`;
}

function spacePage({ space, threads, sort, page, pages, total, user, categories = [], category = null, status = null, origin = null, viewer = {}, footer = '', chatRoom = '', follow = null }) {
    const tabs = Object.keys(SORT_LABELS).filter((s) => s !== 'top' || space.votes !== false).map((s) => `<a class="tab${s === sort ? ' active' : ''}" href="${esc(spaceHref(space.slug, { sort: s, category, status, origin }))}"${s === sort ? ' aria-current="page"' : ''}>${SORT_LABELS[s]}</a>`).join('');
    const filtered = !!(category || status || origin);
    const indexable = space.visibility === 'public' && !space.members_only && !filtered;
    const feedable = space.visibility === 'public' && !space.members_only;
    const chip = (label, href, on) => `<a class="chip${on ? ' active' : ''}" href="${esc(href)}"${on ? ' aria-current="true"' : ''}>${label}</a>`;
    const categoryNav = categories.length ? `<nav class="chips" aria-label="Categories">${chip('All', spaceHref(space.slug, { sort, status, origin }), !category)}${categories.map((c) => chip(`${esc(c.name)} <span class="muted">${num(c.thread_count || 0)}</span>`, spaceHref(space.slug, { sort, status, origin, category: c.slug }), c.slug === category)).join('')}</nav>` : '';
    const statusNav = (space.statuses || []).length ? `<nav class="chips" aria-label="Status">${chip('Any status', spaceHref(space.slug, { sort, category, origin }), !status)}${space.statuses.map((st) => chip(esc(STATUS_LABELS[st] || st), spaceHref(space.slug, { sort, category, origin, status: st }), st === status)).join('')}</nav>` : '';
    // Leave agent-made threads out (12-17, M20): ?origin=user, the same filter the API answers.
    const originNav = `<nav class="chips" aria-label="Who wrote these"><span class="muted small">Written by</span>${chip('Everyone', spaceHref(space.slug, { sort, category, status }), !origin)}${chip('People only', spaceHref(space.slug, { sort, category, status, origin: 'user' }), origin === 'user')}</nav>`;
    const canStart = viewer.can_start !== false;
    const startLabel = space.thread_kind === 'request' ? 'New request' : space.thread_kind === 'roadmap' ? 'New roadmap item' : 'New thread';
    const start = canStart ? `<p><a class="btn btn-primary" href="/forum/${esc(space.slug)}/new"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> ${startLabel}</a>${user ? '' : ' <span class="muted small">Sign in with your OpenVibe account to post.</span>'}</p>`
        : `<p class="muted small">Staff add roadmap items. Open one to ask about it or argue for it, or suggest something new in <a href="/forum/feedback">Feedback</a>.</p>`;
    const categoryName = category ? (categories.find((c) => c.slug === category) || {}).name : null;
    const body = `
<header class="page-head">
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum">Forum</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <span aria-current="page">${esc(space.name)}</span></nav>
  <h1>${esc(space.name)}${visBadge(space)}${feedable ? ` <a class="rss-link" href="/forum/${esc(space.slug)}/feed.xml" title="RSS feed of ${esc(space.name)}"><i class="ovg-fill" data-ov-icon="rss" aria-hidden="true"></i> RSS</a>` : ''}</h1>
  ${space.description ? `<p class="muted">${esc(space.description)}</p>` : ''}
  <div class="space-actions">${start}${followForm(space, follow, `/forum/${space.slug}`)}</div>
</header>
${chatRoom}
${categoryNav}${statusNav}${originNav}
<nav class="tabs sort-tabs" aria-label="Sort threads">${tabs}</nav>
<section data-results>
  ${threads.length ? `<ol class="thread-list">${threads.map((t) => threadRow(t, space)).join('')}</ol>` : filtered ? kit.empty({ icon: 'search', title: 'Nothing here yet', text: 'No thread matches these filters.', action: { href: spaceHref(space.slug), label: `See everything in ${space.name}`, icon: 'grid' } }) : canStart ? kit.empty({ icon: 'chat', title: 'No threads yet', text: 'This forum has no thread yet.', action: { href: `/forum/${space.slug}/new`, label: 'Start the first thread', icon: 'plus' } }) : kit.empty({ icon: 'chat', title: 'Nothing here yet', text: 'No thread has been started here yet.', action: { href: '/forum', label: 'See the other forums', icon: 'grid' } })}
  ${pager((n) => spaceHref(space.slug, { sort, page: n, category, status, origin }), page, pages)}
</section>
${footer}
<footer class="space-foot"><a class="small" href="/forum/${esc(space.slug)}/log">Moderation log</a></footer>`;
    return renderPage({
        title: `${space.name}${categoryName ? ` · ${categoryName}` : ''}${status ? ` · ${STATUS_LABELS[status] || status}` : ''} — ${SORT_LABELS[sort].toLowerCase()} threads${page > 1 ? ` (page ${page})` : ''}`,
        description: `${space.description || `Threads in ${space.name}`} ${num(total)} ${total === 1 ? 'thread' : 'threads'} on OpenVibe.Community.`,
        canonicalPath: spaceHref(space.slug, { sort, page, category, status, origin }),
        robots: indexable ? 'index,follow' : filtered && space.visibility === 'public' && !space.members_only ? 'noindex,follow' : 'noindex,nofollow',
        active: 'spaces',
        feeds: feedable ? [{ title: `OpenVibe.Community — ${space.name}`, href: `/forum/${space.slug}/feed.xml` }] : [],
        jsonLd: [ld.breadcrumbLd([{ name: 'Home', url: '/' }, { name: 'Forum', url: '/forum' }, { name: space.name, url: `/forum/${space.slug}` }])],
        body,
    });
}

/**
 * The thread's moderation as one menu (2026-11-14, the owner: the rows of "Rule applied… / Reason / Pin / Lock / Delete" were
 * "hella confusing and duplicate options"): a shield button opens it; the rule and the reason are asked once, and each
 * action is a button that sends that one form to its own route (formaction; no JS). Status and category keep their own
 * small forms inside the same menu.
 */
/**
 * Follow a forum (server/forum/follows.js; Codex's walk 12-08: no forum Follow anywhere): one button on the forum's page
 * and on each of its threads. A guest's button signs them in and comes back. `back` is the page it returns to.
 */
function followForm(space, follow, back) {
    if (!follow) return '';
    const label = follow.following ? 'Following' : 'Follow';
    const count = follow.followers ? `<span class="muted small follow-count">${num(follow.followers)} ${follow.followers === 1 ? 'follower' : 'followers'}</span>` : '';
    if (!follow.signedIn) return `<span class="follow-form"><a class="tool-btn" href="/auth/login?next=${esc(encodeURIComponent(back))}" title="Sign in to hear of new topics in ${esc(space.name)}"><i class="ovg-fill" data-ov-icon="bell" aria-hidden="true"></i><span class="tool-word">Follow</span></a>${count}</span>`;
    return `<form class="follow-form" method="post" action="/forum/${esc(space.slug)}/follow"><input type="hidden" name="on" value="${follow.following ? 0 : 1}"><input type="hidden" name="back" value="${esc(back)}"><button class="tool-btn${follow.following ? ' is-on' : ''}" type="submit" aria-pressed="${follow.following ? 'true' : 'false'}" title="${follow.following ? `Stop hearing of new topics in ${esc(space.name)}` : `Hear of new topics in ${esc(space.name)}`}"><i class="ovg-fill" data-ov-icon="${follow.following ? 'bell-ring' : 'bell'}" aria-hidden="true"></i><span class="tool-word">${label}</span></button>${count}</form>`;
}

function modActions({ base, space, thread, viewer, categories = [] }) {
    if (!(viewer.can_moderate || viewer.can_delete)) return '';
    // The thread's own author, not a moderator: Delete is a button that says so, with one line to confirm, never an item
    // in a "Moderate" menu (Codex's walk 12-08). The VIP-only switch, when they have it, sits beside it.
    if (!viewer.can_moderate) {
        const gate = viewer.can_gate ? `<form method="post" action="${esc(base)}/members-only"><input type="hidden" name="on" value="${thread.members_only ? 0 : 1}"><button class="tool-btn" type="submit"><i class="ovg-fill" data-ov-icon="star" aria-hidden="true"></i><span class="tool-word">${thread.members_only ? 'Open to everyone' : 'VIP members only'}</span></button></form>` : '';
        const del = viewer.can_delete ? `<details class="tool-menu own-delete"><summary class="tool-btn is-danger" aria-label="Delete this thread"><i class="ovg-fill" data-ov-icon="trash" aria-hidden="true"></i><span class="tool-word">Delete</span></summary>
    <div class="menu-pop"><form class="menu-form" method="post" action="${esc(base)}/delete"><p class="small">This deletes your thread and every reply in it.</p><button class="menu-act is-danger" type="submit"><i class="ovg-fill" data-ov-icon="trash" aria-hidden="true"></i><span>Delete thread</span></button></form></div>
  </details>` : '';
        return gate || del ? `<div class="own-actions">${gate}${del}</div>` : '';
    }
    const act = (icon, label, attrs, cls = '') => `<button class="menu-act${cls}" type="submit" ${attrs}><i class="ovg-fill" data-ov-icon="${icon}" aria-hidden="true"></i><span>${label}</span></button>`;
    const acts = [
        viewer.can_moderate ? act('tack', thread.pinned ? 'Unpin' : 'Pin to the top', `formaction="${esc(base)}/state" name="pinned" value="${thread.pinned ? 0 : 1}"`) : '',
        viewer.can_moderate ? act('lock', thread.locked ? 'Unlock replies' : 'Lock replies', `formaction="${esc(base)}/state" name="locked" value="${thread.locked ? 0 : 1}"`) : '',
        viewer.can_gate ? act('star', thread.members_only ? 'Open to everyone' : 'VIP members only', `formaction="${esc(base)}/members-only" name="on" value="${thread.members_only ? 0 : 1}"`) : '',
        viewer.can_delete ? act('trash', 'Delete thread', `formaction="${esc(base)}/delete"`, ' is-danger') : '',
    ].filter(Boolean).join('');
    const statusForm = viewer.can_moderate && (space.statuses || []).length && thread.status
        ? `<form class="menu-row" method="post" action="${esc(base)}/status"><label class="sr-only" for="thread-status">Status</label><select id="thread-status" name="status">${space.statuses.map((st) => `<option value="${esc(st)}"${st === thread.status ? ' selected' : ''}>${esc(STATUS_LABELS[st] || st)}</option>`).join('')}</select><button class="btn btn-sm" type="submit">Set status</button></form>` : '';
    const categoryForm = categories.length
        ? `<form class="menu-row" method="post" action="${esc(base)}/category"><label class="sr-only" for="thread-category">Category</label><select id="thread-category" name="category"><option value="">No category</option>${categories.map((c) => `<option value="${esc(c.slug)}"${thread.category && thread.category.slug === c.slug ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select><button class="btn btn-sm" type="submit">Set category</button></form>` : '';
    return `<details class="tool-menu mod-menu"><summary class="tool-btn" title="Moderate" aria-label="Moderate this thread"><i class="ovg-fill" data-ov-icon="shield" aria-hidden="true"></i><span class="tool-word">Moderate</span></summary>
    <div class="menu-pop" role="menu">
      <form class="menu-form" method="post" action="${esc(base)}/state">
        ${viewer.can_moderate ? `<div class="menu-why">${moderationFields('thread')}</div>` : ''}
        ${acts}
      </form>
      ${statusForm}${categoryForm}
    </div>
  </details>`;
}

// ── /forum/:space/:slug ────────────────────────────────────────
function postHtml(p, n, { base = '', page = 1, catalogue = [], canModerate = false, counted = false } = {}) {
    if (p.deleted) return `<article class="post post-deleted" id="post-${p.id}"><p class="muted small">#${n} · This post was deleted.</p></article>`;
    return `<article class="post${p.is_opening ? ' post-opening' : ''}" id="post-${p.id}"${viewAttrs('post', p.id, p, counted)}>
    <header class="post-head">${who(p.author)} <span class="sep">·</span> <a class="muted small" href="#post-${p.id}">${timeTag(p.created_at)}</a>${viewCount('post', p.id, p, counted, { before: ' <span class="sep">·</span> ', cls: 'muted small' })}${p.revision > 1 ? ` <span class="sep">·</span> <span class="muted small" title="Edited ${esc(fmtDate(p.updated_at))}">edited</span>` : ''}<span class="post-num muted small">#${n}</span>${postMenu(base, p, canModerate)}</header>
    <div class="md" data-ov-emotes>${postBody(p)}</div>
    ${postImages(p)}
    ${pasteCards(p, counted)}
    ${reactionBar(p, base, page, catalogue)}
  </article>`;
}
/**
 * Pastes attached to a post: a card with the first lines (highlighted), or the screenshot. `inCounted`: the post's
 * thread may be counted (render/view-attrs.js threadCounted); only then does a public paste's card (pasteCounted: not
 * unlisted, not 18+) carry its ref and the place for its views, so nothing in a members-only or adults' thread is counted.
 */
function postBody(p) {
    // The original discussion's Markdown also contains its screenshot. Update its already
    // rendered image/link only when a live paste card gives us that exact address and version.
    const images = new Map((p.pastes || []).filter(x => x.type === 'screenshot' && x.screenshot_url)
        .map(x => [esc(x.screenshot_url), esc(versionedScreenshot(x.screenshot_url, x))]));
    if (!images.size) return p.body_html;
    return String(p.body_html || '').replace(/<(?:img|a)\b[^>]*>/g, tag => tag.replace(/(\s(?:src|href)=")([^"]*)"/, (all, start, src) =>
        images.has(src) ? start + images.get(src) + '"' : all));
}

function pasteCards(p, inCounted = false) {
    const list = p.pastes || [];
    if (!list.length) return '';
    const { highlight, languageLabel } = require('./highlight');
    return `<div class="paste-embeds">${list.map((x) => { const counted = inCounted === true && pasteCounted(x); return `<figure class="paste-embed"${viewAttrs('paste', x.slug, x, counted)}>
      <figcaption><a href="${esc(x.url)}"><i class="ovg-fill" data-ov-icon="${x.type === 'screenshot' ? 'image' : 'code'}" aria-hidden="true"></i> ${esc(x.title || 'Untitled')}</a>
        <span class="muted small">${x.type === 'screenshot' ? 'screenshot' : `${esc(languageLabel ? languageLabel(x.language) : x.language)} · ${num(x.lines)} ${x.lines === 1 ? 'line' : 'lines'}`}${x.visibility === 'unlisted' ? ' · unlisted' : ''}${viewCount('paste', x.slug, x, counted, { before: ' · ' })}</span></figcaption>
      ${x.type === 'screenshot' && x.screenshot_url ? `<a href="${esc(x.url)}"><img src="${esc(versionedScreenshot(x.screenshot_url, x))}" alt="${esc(x.title || 'Screenshot')}" loading="lazy"></a>` : `<pre class="paste-embed-code"><code class="hljs">${highlight(x.excerpt || '', x.language).html}</code></pre>${x.lines > 12 ? `<a class="small" href="${esc(x.url)}">See all ${num(x.lines)} lines</a>` : ''}`}
    </figure>`; }).join('')}</div>`;
}

/** Where a thread came from and where else it lives (the notes under its title). */
function crosspostNotes(c) {
    if (!c) return '';
    const from = c.from ? `<p class="crosspost-note"><i class="ovg-fill" data-ov-icon="swap" aria-hidden="true"></i> Crossposted from <strong>${esc(c.from.space)}</strong>: <a href="${esc(c.from.url)}">${esc(c.from.title)}</a></p>` : '';
    const to = (c.to || []).length ? `<p class="crosspost-note small muted">Also in ${c.to.map((x) => `<a href="${esc(x.url)}">${esc(x.space)}</a>`).join(', ')}</p>` : '';
    return from || to ? `<div class="crosspost">${from}${to}</div>` : '';
}
/** The thread's ⋯ menu: crosspost it to another space (signed in, when there is one). */
function moreMenu(c, base) {
    if (!c || !(c.targets || []).length) return '';
    return `<details class="tool-menu more-menu"><summary class="tool-btn" title="More" aria-label="More for this thread"><i class="ovg-fill" data-ov-icon="more" aria-hidden="true"></i></summary>
    <div class="menu-pop" role="menu"><form class="menu-row" method="post" action="${esc(base)}/crosspost"><label class="sr-only" for="crosspost-to">Crosspost to</label><select id="crosspost-to" name="to">${c.targets.map((t) => `<option value="${esc(t.slug)}">${esc(t.name)}</option>`).join('')}</select><button class="btn btn-sm" type="submit"><i class="ovg-fill" data-ov-icon="swap" aria-hidden="true"></i> Crosspost</button></form></div></details>`;
}
/**
 * Where a thread came from, where else it lives, and (signed in) a form to crosspost it to another space.
 */
function crosspostBlock(c, base) {
    if (!c) return '';
    const from = c.from ? `<p class="crosspost-note"><i class="ovg-fill" data-ov-icon="swap" aria-hidden="true"></i> Crossposted from <strong>${esc(c.from.space)}</strong>: <a href="${esc(c.from.url)}">${esc(c.from.title)}</a></p>` : '';
    const to = (c.to || []).length ? `<p class="crosspost-note small muted">Also in ${c.to.map((x) => `<a href="${esc(x.url)}">${esc(x.space)}</a>`).join(', ')}</p>` : '';
    const form = (c.targets || []).length ? `<details class="crosspost-form"><summary><i class="ovg-fill" data-ov-icon="swap" aria-hidden="true"></i> Crosspost</summary>
      <form class="inline-form" method="post" action="${esc(base)}/crosspost"><label class="sr-only" for="crosspost-to">Crosspost to</label><select id="crosspost-to" name="to">${c.targets.map((t) => `<option value="${esc(t.slug)}">${esc(t.name)}</option>`).join('')}</select><button class="btn btn-sm" type="submit">Crosspost</button></form></details>` : '';
    return from || to || form ? `<div class="crosspost">${from}${to}${form}</div>` : '';
}

/**
 * A post's images. A description AI wrote (alt_source 'ai', the composer's auto caption) is said to be AI's, in the
 * alt text a screen reader reads and in a line under the pictures, so a wrong guess is not taken for the poster's
 * own words (plan 115).
 */
function postImages(p) {
    const list = p.attachments || [];
    if (!list.length) return '';
    const byAi = (a) => a.alt_source === 'ai' && !!a.alt;
    const alt = (a) => (byAi(a) ? `AI description: ${a.alt}` : a.alt || a.filename || 'Image');
    const ai = list.filter((a) => /^image\//.test(a.mime || '') && byAi(a)).length;
    const note = ai ? `<p class="post-images-ai small muted"><span class="badge badge-ai" title="Written by AI, not by a person">AI</span> ${ai === 1 ? 'Picture description by AI. It can be wrong.' : 'Picture descriptions by AI. They can be wrong.'}</p>` : '';
    return `<div class="post-images">${list.map((a) => /^image\//.test(a.mime || '')
        ? `<a href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="${esc(alt(a))}" loading="lazy" decoding="async"></a>`
        : `<a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.filename || 'Download file')}</a>`).join('')}</div>${note}`;
}
/**
 * A post's ratings (Facepunch-style): the ratings given, as buttons that take yours back or switch to them,
 * and a picker with every rating (no JS: a <details> and a form). `base` is the thread's path.
 */
function reactionBar(p, base, page, catalogue = []) {
    const given = p.reactions || [];
    if (!given.length && !p.can_react) return '';
    const title = (r) => `${r.label}${r.raters && r.raters.length ? `: ${r.raters.join(', ')}${r.count > r.raters.length ? ` and ${num(r.count - r.raters.length)} more` : ''}` : ''}`;
    const chip = (r) => (p.can_react
        ? `<button class="rx rx-${esc(r.group || 'positive')}${r.mine ? ' mine' : ''}" type="submit" name="reaction" value="${esc(r.key)}" title="${esc(title(r))}" aria-pressed="${r.mine ? 'true' : 'false'}" aria-label="${esc(`${r.label}, ${r.count}`)}"><span aria-hidden="true">${r.emoji}</span> ${num(r.count)}</button>`
        : `<span class="rx rx-${esc(r.group || 'positive')}" title="${esc(title(r))}"><span aria-hidden="true">${r.emoji}</span> ${num(r.count)}<span class="sr-only"> ${esc(r.label)}</span></span>`);
    const picker = p.can_react && catalogue.length ? `<details class="rx-pick"><summary><i data-ov-icon="smile" aria-hidden="true"></i> Rate</summary><div class="rx-menu">${['positive', 'negative', 'utility'].map((g) => {
        const list = catalogue.filter((r) => r.group === g);
        return list.length ? `<div class="rx-row">${list.map((r) => `<button class="rx-btn rx-${g}" type="submit" name="reaction" value="${esc(r.key)}" title="${esc(r.label)}"><span aria-hidden="true">${r.emoji}</span> ${esc(r.label)}</button>`).join('')}</div>` : '';
    }).join('')}</div></details>` : '';
    const inner = `${given.map(chip).join('')}${picker}`;
    return p.can_react
        ? `<form class="reactions" method="post" action="${esc(base)}/react" aria-label="Ratings"><input type="hidden" name="post" value="${Number(p.id)}"><input type="hidden" name="page" value="${Number(page) || 1}">${inner}</form>`
        : `<div class="reactions" aria-label="Ratings">${inner}</div>`;
}

const pasteField = (value = '') => `<label class="field"><span>Pastes (optional: up to 4 paste links or codes, separated by spaces)</span><input type="text" name="pastes" maxlength="400" value="${esc(value || '')}" placeholder="https://openvibe.community/p/…"></label>`;
/** The images a refused post had, ticked so the next send keeps them (untick one to leave it out; no JS needed). */
const keptImages = (kept = []) => (kept.length ? `<p class="muted small">${kept.length === 1 ? 'Your image is still attached.' : 'Your images are still attached.'} Untick one to leave it out.</p><div class="chips">${kept.map((a) => `<label class="kept-image"><input type="checkbox" name="attachments" value="${esc(a.media_id)}" checked data-attachment-kept><img src="${esc(a.url)}" alt="${esc(a.alt || a.filename || 'Image')}" width="56" height="56" loading="lazy" decoding="async"></label>`).join('')}</div>` : '');
const imageField = (on, space, kept = []) => (on ? `<div class="field attachments-field"><span>Images (optional, up to 4; PNG, JPEG, GIF or WebP, 8 MB each)</span>
${keptImages(kept)}<div data-attachment-upload data-space="${esc(space.slug)}"></div>
<p class="muted small" data-attachment-status role="status" aria-live="polite"></p>
<noscript><p class="muted small">Choosing images needs JavaScript; the rest of this form works without it.</p></noscript>
</div>` : keptImages(kept));

function voteForm(base, thread, viewer) {
    if (!viewer.can_vote) return `<div class="vote"><span class="vote-score" title="Score">${num(thread.score)}</span></div>`;
    const btn = (value, icon, label) => {
        const active = thread.my_vote === value;
        return `<button class="vote-btn${active ? ' active' : ''}" type="submit" name="value" value="${active ? 0 : value}" aria-pressed="${active}" aria-label="${label}"><i class="ovg-fill" data-ov-icon="${icon}" aria-hidden="true"></i></button>`;
    };
    return `<form class="vote" method="post" action="${esc(base)}/vote">${btn(1, 'arrow-up', 'Upvote')}<span class="vote-score" title="Score">${num(thread.score)}</span>${btn(-1, 'arrow-down', 'Downvote')}</form>`;
}

/**
 * The author's (or a moderator's) Labels box on a thread: a fold whose line says what is set, the picker, and Save.
 * Empty for anyone else.
 */
function labelsBox(base, thread, viewer) {
    if (!viewer || !viewer.can_label) return '';
    const now = labelsUi.inForce(thread);
    const line = now.length ? now.map((l) => labelsUi.NAMES[l]).join(', ') : 'None set';
    return `<details class="labels-box" id="labels"><summary><span class="labels-box-title"><i class="ovg-fill" data-ov-icon="tag" aria-hidden="true"></i> Labels</span> <span class="labels-box-line">${esc(line)}</span></summary>
  <form method="post" action="${esc(base)}/labels" class="labels-form">
  ${labelsUi.picker({ current: now, suggested: labelsUi.suggestedOf(thread), id: 'thread-labels' })}
  <div class="form-actions"><button class="btn btn-primary" type="submit">Save labels</button></div>
  </form>
</details>`;
}

function threadPage({ achievement = null, space, thread, posts, page, pages, perPage = 50, viewer, user, error = null, draft = '', draftPastes = '', categories = [], attachmentsEnabled = false, kept = [], reactions = [], crosspost = null, undoId = null, follow = null, openView = null, train = true, mentionsLd = [] }) {
    const base = `/forum/${space.slug}/${thread.slug}`;
    const opening = posts.find((p) => p.is_opening) || null;
    const gated = !!(space.members_only || thread.members_only);
    const indexable = space.visibility === 'public' && !gated;
    const first = (page - 1) * perPage;
    const replyBlock = viewer.can_reply
        ? `<form class="paste-form reply-form" method="post" action="${esc(base)}/reply" id="reply" data-ovc-compose data-ovc-skin="classic" data-ovc-preset="comment" data-ovc-preview="/api/forum/preview">
    ${error ? `<p class="alert alert-error" role="alert">${esc(error)}</p>` : ''}
    <label class="field"><span class="sr-only">Reply (Markdown)</span><textarea name="body" rows="4" maxlength="40000" required placeholder="Write a reply…">${esc(draft)}</textarea></label>
    ${imageField(attachmentsEnabled, space, kept)}
    ${pasteField(draftPastes)}
    <div class="form-actions"><button class="btn btn-primary" type="submit"><i class="ovg-fill" data-ov-icon="reply" aria-hidden="true"></i> Reply</button><span class="muted small">**bold**, *italic*, \`code\`, \`\`\` blocks, [links](https://…), &gt; quotes and lists.</span></div>
  </form>`
        : thread.locked ? '<p class="alert">This thread is locked.</p>'
            : !user ? `<p class="alert"><a href="/auth/login?next=${encodeURIComponent(base)}">Sign in with your OpenVibe account</a> to reply.</p>` : '';
    const modBlock = modActions({ base, space, thread, viewer, categories });
    const labels = labelsUi.inForce(thread);
    const labelBox = labelsBox(base, thread, viewer);
    const counted = threadCounted(thread, space);

    const body = `
<article class="thread">
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum">Forum</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum/${esc(space.slug)}">${esc(space.name)}</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <span aria-current="page">${esc(ld.clean(thread.title, 60))}</span></nav>
  <header class="thread-head">
    ${space.votes === false ? '' : voteForm(base, thread, viewer)}
    <div>
      <h1>${thread.pinned ? '<i class="ovg-fill" data-ov-icon="tack" title="Pinned" aria-hidden="true"></i><span class="sr-only">Pinned</span> ' : ''}${thread.locked ? '<i class="ovg-fill" data-ov-icon="lock" title="Locked" aria-hidden="true"></i><span class="sr-only">Locked</span> ' : ''}${esc(thread.title)}${vipBadge(thread)}</h1>
      ${thread.status || thread.category ? `<p class="thread-tags">${statusBadge(thread)}${categoryBadge(thread, space)}</p>` : ''}
      ${labelsUi.chips(labels)}
      <p class="paste-meta">${who(thread.author)} <span class="sep">·</span> <time datetime="${esc(thread.created_at || '')}" data-ov-time="day">${esc(fmtDate(thread.created_at))}</time> ${viewCount('thread', thread.id, thread, counted, { standalone: true, before: '<span class="sep">·</span>' })} <span class="sep">·</span> <span class="stat"><i class="ovg-fill" data-ov-icon="chat" aria-hidden="true"></i> ${num(thread.reply_count)} ${thread.reply_count === 1 ? 'reply' : 'replies'}</span></p>
      <div class="thread-tools">${followForm(space, follow, base)}<a class="tool-btn" href="${esc(base)}/feed.xml" title="This thread's replies as an RSS feed"><i class="ovg-fill" data-ov-icon="rss" aria-hidden="true"></i><span class="tool-word">RSS</span></a>${moreMenu(crosspost, base)}${modBlock}<span class="tool-ask">${kit.askAgent({ text: `About the forum thread “${thread.title}” (${config.baseUrl}${base}): ` })}</span></div>
    </div>
  </header>
  ${require('./achievement').render(achievement)}
  ${crosspostNotes(crosspost)}
  ${labelBox}
${undoId ? `<form class="comment-undo" id="posts" method="post" action="${esc(base)}/post/${esc(undoId)}/restore" role="status"><span>Reply deleted.</span><button type="submit" class="btn btn-sm btn-primary">Undo</button><small>You can bring it back for two minutes.</small></form>` : ''}
  <div class="posts"${labelsUi.attrs(labels, { owner: thread.author && thread.author.subject, opened: true })}>${posts.map((p, i) => postHtml(p, first + i + 1, { base, page, catalogue: reactions, canModerate: viewer.can_moderate, counted })).join('\n')}</div>
  ${pager((n) => `${base}${n > 1 ? `?page=${n}` : ''}`, page, pages, ['Earlier', 'Later'])}
  ${page === pages ? replyBlock : `<p class="muted"><a href="${esc(base)}?page=${pages}#reply">Go to the last page to reply</a></p>`}
</article>`;
    const description = gated ? `A thread for VIP members in ${space.name} on OpenVibe.Community.` : (ld.clean(opening ? markdownToText(opening.body_markdown, 200) : thread.title, 200) || thread.title);
    const threadLd = gated ? null : ld.threadLd({ space, thread, posts, opening, description });
    if (threadLd && Array.isArray(mentionsLd) && mentionsLd.length) threadLd.mentions = mentionsLd;
    return renderPage({
        title: `${thread.title}${page > 1 ? ` (page ${page})` : ''}`,
        description,
        canonicalPath: `${base}${page > 1 ? `?page=${page}` : ''}`,
        ...(openView ? { openView } : {}),
        train,   // false: someone whose words are on this page said no to AI training (server/identity/ai-training.js)
        robots: indexable ? 'index,follow' : 'noindex,nofollow',
        ogType: 'article',
        published: thread.created_at || undefined,
        modified: (opening && opening.updated_at) || undefined,
        active: 'spaces',
        historyType: 'thread',
        historyTitle: thread.title,
        footerVariant: 'compact',
        styles: ['kit.css', ...(attachmentsEnabled ? ['ov-upload.css'] : [])],
        scripts: ['ov-composer.js', ...(achievement ? ['ov-home.js'] : []), ...(attachmentsEnabled ? ['ov-upload.js'] : [])],
        ...(labelBox ? { pageCss: ['labels.css'] } : {}),
        feeds: [
            ...(space.visibility === 'public' && !space.members_only ? [{ title: `OpenVibe.Community — ${space.name}`, href: `/forum/${space.slug}/feed.xml` }] : []),
            { title: `OpenVibe.Community — ${thread.title}`, href: `${base}/feed.xml` },
        ],
        jsonLd: [
            ...(threadLd ? [threadLd] : []),
            ld.breadcrumbLd([{ name: 'Home', url: '/' }, { name: 'Forum', url: '/forum' }, { name: space.name, url: `/forum/${space.slug}` }, { name: thread.title, url: base }]),
        ],
        body,
    });
}

// ── /forum/:space/new ────────────────────────────────────────────
function newThreadPage({ space, user, values = {}, error = null, categories = [], attachments = false, kept = [] }) {
    const categoryField = categories.length ? `<label class="field"><span>Category</span><select name="category"><option value="">None</option>${categories.map((c) => `<option value="${esc(c.slug)}"${values.category === c.slug ? ' selected' : ''}>${esc(c.name)}${c.description ? ` — ${esc(c.description)}` : ''}</option>`).join('')}</select></label>` : '';
    const form = user ? `<form class="paste-form" method="post" action="/forum/${esc(space.slug)}/new" data-ovc-compose data-ovc-skin="classic" data-ovc-preset="post" data-ovc-preview="/api/forum/preview" data-ovc-user="${esc(JSON.stringify({ display_name: user.display_name || user.username || 'you' }))}">
  ${error ? `<p class="alert alert-error" role="alert">${esc(error)}</p>` : ''}
  ${space.thread_kind === 'request' ? '<p class="muted small">A request is open to votes. Search first: if it is already here, vote for it instead.</p>' : ''}
  <label class="field"><span>Title</span><input type="text" name="title" minlength="3" maxlength="200" required value="${esc(values.title || '')}" placeholder="What is it about?"></label>
  ${categoryField}
  <label class="field"><span>Post (Markdown)</span><textarea name="body" rows="14" maxlength="40000" required placeholder="Say it, own it.">${esc(values.body || '')}</textarea></label>
  ${imageField(attachments, space, kept)}
  ${pasteField(values.pastes)}
  ${labelsUi.picker({ current: values.labels || [], id: 'new-labels' })}
  <label class="check"><input type="checkbox" name="members_only" value="1"${values.members_only ? ' checked' : ''}> Only my OpenVibe.VIP members can read and reply</label>
  <div class="form-actions">
    <button class="btn btn-primary" type="submit" data-ov-guide="community.thread"><i class="ovg-fill" data-ov-icon="plane" aria-hidden="true"></i> Post thread</button>
    <span class="muted small">Posting as <strong${nameAttr(user)}>${esc(user.display_name || user.username || 'you')}</strong>. By posting you agree to the <a href="/terms">rules</a>.</span>
  </div>
</form>` : `<p class="alert"><a href="/auth/login?next=${encodeURIComponent(`/forum/${space.slug}/new`)}">Sign in with your OpenVibe account</a> to start a thread. Reading needs no account.</p>`;
    const body = `
<header class="page-head">
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum">Forum</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum/${esc(space.slug)}">${esc(space.name)}</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <span aria-current="page">New thread</span></nav>
  <h1>New thread in ${esc(space.name)}</h1>
</header>
${form}`;
    return renderPage({
        title: `New thread · ${space.name}`,
        description: `Start a thread in ${space.name} on OpenVibe.Community.`,
        canonicalPath: `/forum/${space.slug}/new`,
        robots: 'noindex,follow',
        active: 'spaces',
        footerVariant: 'compact',
        ...(user ? { pageCss: ['labels.css'] } : {}),
        scripts: ['ov-composer.js', ...(attachments ? ['ov-upload.js'] : [])],
        ...(attachments ? { styles: ['ov-upload.css'] } : {}),
        body,
    });
}

// ── members-only teaser (403) ────────────────────────────────
/**
 * What someone without the creator's VIP membership sees: the space (and thread title), why, and
 * the join link — never a post. `reason` is VIP's (not_signed_in, not_a_member, vip_unavailable, …).
 */
function membersOnlyPage({ space, thread = null, members_only: mo = null, reason, user, next = '/forum' }) {
    const creator = mo && mo.owner_username ? `@${mo.owner_username}` : 'this creator';
    const creatorHtml = mo && mo.owner_username ? wearName({ username: mo.owner_username }, creator) : esc(creator);
    const why = reason === 'not_signed_in' || !user
        ? `<p><a class="btn" href="/auth/login?next=${encodeURIComponent(next)}">Sign in</a> if you are already a member.</p>`
        : reason === 'vip_unavailable' || reason === 'entitlement_unknown'
            ? '<p class="muted">We could not confirm your membership just now. Try again in a moment.</p>'
            : '<p class="muted">Your account does not have an active membership for this.</p>';
    const crumbs = `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum">Forum</a> <i data-ov-icon="chevron" aria-hidden="true"></i> ${thread ? `<a href="/forum/${esc(space.slug)}">${esc(space.name)}</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <span aria-current="page">${esc(ld.clean(thread.title, 60))}</span>` : `<span aria-current="page">${esc(space.name)}</span>`}</nav>`;
    const body = `
<header class="page-head">
  ${crumbs}
  <h1>${esc(thread ? thread.title : space.name)} <span class="badge badge-vis badge-vip"><i class="ovg-fill" data-ov-icon="star" aria-hidden="true"></i> VIP members only</span></h1>
  ${!thread && space.description ? `<p class="muted">${esc(space.description)}</p>` : ''}
</header>
<section class="members-only">
  <p>This ${thread ? 'thread' : 'forum'} is for members of ${creatorHtml} on OpenVibe.VIP. Members read and reply; everyone else sees this page.</p>
  <p>${vipJoin(mo)}</p>
  ${why}
</section>`;
    return renderPage({
        title: `${thread ? thread.title : space.name} · members only`,
        description: `For ${creator}'s OpenVibe.VIP members on OpenVibe.Community.`,
        canonicalPath: thread ? `/forum/${space.slug}/${thread.slug}` : `/forum/${space.slug}`,
        robots: 'noindex,nofollow',
        active: 'spaces',
        footerVariant: 'compact',
        body,
    });
}

// ── /forum/:space/log ────────────────────────────────────────────
/** What a log row removed, as the public log may name it: a live title, a post in it, or a removed thread. */
function logTarget(e) {
    if (!e.thread) return '<span class="muted">a removed thread</span>';
    const title = `<a href="${esc(e.thread.url)}">${esc(e.thread.title)}</a>`;
    return e.post_id ? `a post in ${title}` : title;
}

/**
 * A space's public moderation log: a plain table on a computer and stacked rows on a phone (the
 * board table's own small-screen rules). No moderator is named — only the role that acted.
 */
function moderationLogPage({ space, entries }) {
    // On a phone each row is a card (public/css/community.css, .mod-log): the action and what it touched, the reason,
    // then the rule, who and when in one small line. A missing rule or reason is "—" on the table and left out there.
    const rows = entries.map((e) => `<tr>
      <td data-label="When" class="log-when">${timeTag(e.created_at)}</td>
      <td data-label="What" class="log-what">${logTarget(e)}</td>
      <td data-label="Action" class="log-act"><span class="badge">${esc(ACTION_LABELS[e.action] || e.action)}</span></td>
      <td data-label="Rule" class="log-rule${e.rule ? '' : ' is-none'}">${e.rule ? esc(e.rule) : '<span class="muted">—</span>'}</td>
      <td data-label="Reason" class="log-reason${e.reason ? '' : ' is-none'}">${e.reason ? esc(e.reason) : '<span class="muted">—</span>'}</td>
      <td data-label="By" class="log-by">${esc(ROLE_LABELS[e.actor_role] || e.actor_role)}</td>
    </tr>`).join('');
    const body = `
<header class="page-head">
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum">Forum</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <a href="/forum/${esc(space.slug)}">${esc(space.name)}</a> <i data-ov-icon="chevron" aria-hidden="true"></i> <span aria-current="page">Moderation log</span></nav>
  <h1>Moderation log</h1>
  <p class="muted">What moderation did in ${esc(space.name)} and why. Newest first; who acted is shown by role only.</p>
</header>
${entries.length ? `<table class="board-table mod-log"><caption class="sr-only">Moderation actions in ${esc(space.name)}</caption>
  <thead><tr><th scope="col">When</th><th scope="col">What</th><th scope="col">Action</th><th scope="col">Rule</th><th scope="col">Reason</th><th scope="col">By</th></tr></thead>
  <tbody>${rows}</tbody></table>` : kit.empty({ icon: 'shield', title: 'No moderation actions yet', text: 'Nothing has been moderated in this forum yet.' })}
<footer class="space-foot"><a class="small" href="/forum/${esc(space.slug)}">Back to ${esc(space.name)}</a>${space.visibility === 'public' && !space.members_only ? `<span class="sep"> · </span><a class="small" href="/forum/${esc(space.slug)}/feed.xml">RSS</a>` : ''}</footer>`;
    return renderPage({
        title: `Moderation log · ${space.name}`,
        description: `What moderation did in ${space.name} on OpenVibe.Community, and why: the action, the rule and the reason.`,
        canonicalPath: `/forum/${space.slug}/log`,
        robots: space.visibility === 'public' && !space.members_only ? 'index,follow' : 'noindex,nofollow',
        active: 'spaces',
        footerVariant: 'compact',
        pageCss: ['modlog.css'],
        styles: ['kit.css'],
        jsonLd: [ld.breadcrumbLd([{ name: 'Home', url: '/' }, { name: 'Forum', url: '/forum' }, { name: space.name, url: `/forum/${space.slug}` }, { name: 'Moderation log', url: `/forum/${space.slug}/log` }])],
        body,
    });
}

module.exports = { labelsBox,
    spacesPage, spacePage, threadPage, newThreadPage, membersOnlyPage, moderationLogPage, spaceHref, who, chatRoomBox,
    pager, visBadge, vipBadge, statusBadge, categoryBadge, voteForm, modActions, reactionBar, postImages, imageField, pasteField, postBody, pasteCards, crosspostBlock, STATUS_LABELS,
    postModerationForm, followForm,
};
