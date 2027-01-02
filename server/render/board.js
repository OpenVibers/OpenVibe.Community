'use strict';

/**
 * Forum-style pages, after vBulletin and SMF: the board index at /forum (every space, grouped, with topics,
 * posts and the last post), a forum-style space as a topic table (Replies, Views, Last post; sticky topics
 * first; bumped by the newest post) and a topic as posts with the author's panel beside each (picture,
 * posts, since when, the ratings they get most), with Quote. Feed-style spaces keep render/forum.js
 * (subreddit-like cards, votes, hot/new/top); both share threads, posts, ratings, images and pastes.
 * Complete without JavaScript: every action is a link or a form post.
 */
const ld = require('./jsonld');
const { renderPage } = require('./layout');
const { escapeHtml: esc } = require('./highlight');
const { markdownToText } = require('./markdown');
const { timeTag, fmtDate, num, avatarUrl, mediaW, authorHtml, wearName, nameAttr } = require('./pages');
const { viewAttrs, viewCount, threadCounted } = require('./view-attrs');
const f = require('./forum');
const labelsUi = require('./labels');
const kit = require('openvibe-shared/kit');
const config = require('../config');

const STYLE_LABELS = { forum: 'Classic', feed: 'Feed' };   // the two styles, as the Forum page and the settings name them
const monthYear = (iso) => { const d = iso ? new Date(iso) : null; return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : null; };
const crumbs = (items) => `<nav class="crumbs" aria-label="Breadcrumb">${items.map(([label, href], i) => (i === items.length - 1 ? `<span aria-current="page">${esc(label)}</span>` : `<a href="${esc(href)}">${esc(label)}</a>`)).join(' <i data-ov-icon="chevron" aria-hidden="true"></i> ')}</nav>`;
const trail = (space) => [['Home', '/'], ['Forum', '/forum'], ...(space.group ? [[space.group.name, `/forum#g-${space.group.slug}`]] : []), ...(space.parent ? [[space.parent.name, `/forum/${space.parent.slug}`]] : [])];
const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;

/** One space as a board-index row: icon, name, description, child boards, topics, posts, last post. */
function boardRow(sp) {
    const icon = sp.style === 'forum' ? 'chat' : 'fire';
    const last = sp.last_post
        ? `<a href="${esc(sp.last_post.thread.url)}#post-${Number(sp.last_post.id)}">${esc(ld.clean(sp.last_post.thread.title, 48))}</a><span class="small muted">by ${sp.last_post.author ? wearName(sp.last_post.author, sp.last_post.author.display_name || sp.last_post.author.username || 'someone') : 'someone'}${sp.last_post.author && sp.last_post.author.via && sp.last_post.author.via.name ? ` <span class="badge badge-via" title="Posted by ${esc(sp.last_post.author.via.name)} for this person, with their permission">via ${esc(sp.last_post.author.via.name)}</span>` : ''} · ${timeTag(sp.last_post.created_at)}</span>`
        : '<span class="muted small">No posts yet</span>';
    const children = (sp.children || []).length ? `<p class="small board-children">Child boards: ${sp.children.map((c) => `<a href="/forum/${esc(c.slug)}">${esc(c.name)}</a>`).join(', ')}</p>` : '';
    return `<tr>
      <td class="board-name"><span class="board-icon" aria-hidden="true"><i class="ovg-fill" data-ov-icon="${esc(icon)}"></i></span><div>
        <a class="board-title" href="/forum/${esc(sp.slug)}">${esc(sp.name)}</a> <span class="badge badge-style">${STYLE_LABELS[sp.style] || 'Feed'}</span>${f.visBadge(sp)}
        ${sp.description ? `<p class="muted small">${esc(sp.description)}</p>` : ''}${children}
      </div></td>
      <td class="num" data-label="Topics">${num(sp.thread_count)}</td>
      <td class="num" data-label="Posts">${num(sp.post_count)}</td>
      <td class="board-last" data-label="Last post">${last}</td>
    </tr>`;
}

function boardTable(spaces, caption) {
    return `<table class="board-table"><caption class="sr-only">${esc(caption)}</caption>
    <thead><tr><th scope="col">Forum</th><th scope="col" class="num">Topics</th><th scope="col" class="num">Posts</th><th scope="col">Last post</th></tr></thead>
    <tbody>${spaces.map(boardRow).join('')}</tbody></table>`;
}

// ── /forum ───────────────────────────────────────────────────────
/** The index's foot, as old forums ended theirs (12-11): who is here now, and the statistics. */
function boardFoot(stats, online) {
    if (!stats && !online) return '';
    const here = online ? `<div class="board-foot-part"><h2 class="board-foot-h" id="bf-online"><i class="ovg-fill" data-ov-icon="eye" aria-hidden="true"></i> Who's online</h2>
    <p>In total there ${online.total === 1 ? 'is' : 'are'} <b>${num(online.total)}</b> ${online.total === 1 ? 'person' : 'people'} on OpenVibe.Community: ${plural(online.members, 'member', 'members')} and ${plural(online.guests, 'guest', 'guests')}.</p>
    ${online.people.length ? `<p class="board-foot-who">${online.people.map((p) => `<a href="https://openvibe.live/@${encodeURIComponent(p.username)}" rel="noopener"${nameAttr(p)}>${esc(p.name)}</a>`).join(', ')}</p>` : ''}</div>` : '';
    const st = stats ? `<div class="board-foot-part"><h2 class="board-foot-h" id="bf-stats"><i class="ovg-fill" data-ov-icon="chart" aria-hidden="true"></i> Statistics</h2>
    <p>Our members have made <b>${num(stats.posts)}</b> ${stats.posts === 1 ? 'post' : 'posts'} in <b>${num(stats.topics)}</b> ${stats.topics === 1 ? 'topic' : 'topics'}; ${plural(stats.people, 'person has', 'people have')} posted.${stats.newest ? ` Newest topic: <a href="${esc(stats.newest.url)}">${esc(stats.newest.title)}</a>.` : ''}</p></div>` : '';
    return `<section class="board-foot" aria-label="Who's online and statistics">${here}${st}</section>`;
}

function boardIndexPage({ groups = [], user, canModerate = false, stats = null, online = null }) {
    const body = `
<header class="page-head">
  ${crumbs([['Home', '/'], ['Forum', '/forum']])}
  <div class="page-head-row"><h1>Forum</h1>${canModerate ? '<a class="btn btn-sm" href="/forum/new"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> New forum</a>' : ''}</div>
  <p class="muted">Talk with the people of OpenVibe.${user ? '' : ' Read freely; <a href="/auth/login?next=%2Fforum">sign in</a> to post and vote.'} What is happening everywhere: <a href="/pulse">Pulse</a>.</p>
</header>
${groups.length ? groups.map((g) => `<section class="board-group" id="g-${esc(g.slug || 'more')}" aria-labelledby="gh-${esc(g.slug || 'more')}">
  <h2 class="board-group-h" id="gh-${esc(g.slug || 'more')}">${esc(g.name)}</h2>
  ${g.description ? `<p class="muted small board-group-p">${esc(g.description)}</p>` : ''}
  ${boardTable(g.spaces, g.name)}
</section>`).join('') : kit.empty({ icon: 'chat', title: 'No forums yet', text: 'No forum has been started here yet.', action: canModerate ? { href: '/forum/new', label: 'New forum', icon: 'plus' } : { href: '/pulse', label: 'See what is happening', icon: 'live' } })}
${boardFoot(stats, online)}
${user ? '' : '<p class="muted small">Sign in with your OpenVibe account to post.</p>'}`;
    return renderPage({
        title: 'Forum',
        description: 'Forums on OpenVibe.Community: general talk, help, feedback and feature requests, the roadmap, a showcase of what people make, and off-topic.',
        canonicalPath: '/forum',
        active: 'spaces',
        feeds: [{ title: 'OpenVibe.Community — latest threads', href: '/forum/feed.xml' }],
        jsonLd: [ld.breadcrumbLd([{ name: 'Home', url: '/' }, { name: 'Forum', url: '/forum' }])],
        styles: ['kit.css'],
        body,
    });
}

/** A topic's page links (1 2 3 … last) for the topic table. */
function topicPages(base, pages) {
    if (pages <= 1) return '';
    const n = pages <= 5 ? Array.from({ length: pages }, (_, i) => i + 1) : [1, 2, 3, null, pages];
    return ` <span class="topic-pages">Pages: ${n.map((p) => (p ? `<a href="${esc(base)}${p > 1 ? `?page=${p}` : ''}">${p}</a>` : '…')).join(' ')}</span>`;
}

function topicRow(t, space) {
    const base = `/forum/${space.slug}/${t.slug}`;
    const icon = t.locked ? 'lock' : t.pinned ? 'tack' : t.reply_count >= 15 ? 'fire' : 'chat';
    const label = t.locked ? 'Locked' : t.pinned ? 'Sticky' : t.reply_count >= 15 ? 'Hot topic' : 'Topic';
    const who = (a) => {
        if (!a) return 'someone';
        const named = wearName(a, a.display_name || a.username || 'someone');
        return a.via && a.via.name ? `${named} <span class="badge badge-via" title="Posted by ${esc(a.via.name)} for this person, with their permission">via ${esc(a.via.name)}</span>` : named;
    };
    const labels = labelsUi.inForce(t);
    const counted = threadCounted(t, space);
    return `<tr class="${t.pinned ? 'sticky' : ''}"${viewAttrs('thread', t.id, t, counted)}${labelsUi.attrs(labels, { owner: t.author && t.author.subject })}>
      <td class="topic-icon" aria-hidden="true"><i class="ovg-fill" data-ov-icon="${esc(icon)}" title="${label}"></i></td>
      <td class="topic-main"${labels.length ? ' data-ov-labels-media' : ''}>${t.pinned ? '<span class="badge badge-sticky">Sticky</span> ' : ''}<a class="topic-title" href="${esc(base)}">${esc(t.title)}</a>${f.statusBadge(t)}${f.categoryBadge(t, space)}${f.vipBadge(t)}
        ${labelsUi.chips(labels)}
        <span class="small muted topic-by">Started by ${who(t.author)} · ${timeTag(t.created_at)}${topicPages(base, t.pages || 1)}</span></td>
      <td class="num" data-label="Replies">${num(t.reply_count)}</td>
      <td class="num" data-label="Views">${viewCount('thread', t.id, t, counted)}</td>
      <td class="board-last" data-label="Last post">${timeTag(t.last_activity_at)}<span class="small muted">by ${who(t.last_post ? t.last_post.author : t.author)}${t.last_post ? ` <a href="${esc(base)}${t.pages > 1 ? `?page=${t.pages}` : ''}#post-${Number(t.last_post.id)}" aria-label="Go to the last post"><i data-ov-icon="chevrons-right" aria-hidden="true"></i></a>` : ''}</span></td>
    </tr>`;
}

/** Moderators: the space's settings (style, votes, ratings, group, description), no JS. */
function settingsForm(space, groups = []) {
    const opt = (v, label, on) => `<option value="${esc(v)}"${on ? ' selected' : ''}>${esc(label)}</option>`;
    return `<details class="space-settings"><summary><i class="ovg-fill" data-ov-icon="gear" aria-hidden="true"></i> Forum settings</summary>
<form class="paste-form" method="post" action="/forum/${esc(space.slug)}/settings">
  <label class="field"><span>Name</span><input name="name" required minlength="2" maxlength="60" value="${esc(space.name)}"></label>
  <label class="field"><span>Description</span><input name="description" maxlength="300" value="${esc(space.description || '')}"></label>
  <label class="field"><span>Style</span><select name="style">${opt('forum', 'Classic: newest reply first, author panels, quotes', space.style === 'forum')}${opt('feed', 'Feed: ranked by votes, hot/new/top', space.style !== 'forum')}</select></label>
  <label class="check"><input type="checkbox" name="votes" value="1"${space.votes ? ' checked' : ''}> Up and down votes</label>
  <label class="check"><input type="checkbox" name="reactions" value="1"${space.reactions ? ' checked' : ''}> Ratings on posts (Agree, Winner, Funny…)</label>
  <label class="field"><span>Group on the board index</span><select name="group">${opt('', 'None', !space.group)}${groups.map((g) => opt(g.slug, g.name, space.group && space.group.slug === g.slug)).join('')}</select></label>
  <div class="form-actions"><button class="btn btn-primary" type="submit">Save settings</button></div>
</form></details>`;
}

/**
 * Moderators: who moderates the space, a remove (or "Step down") button per person, and an add-by-@username form, no
 * JS. `me` is the viewer's subject; `error` is a refused add or remove, shown in the box (which then opens).
 */
function moderatorsBox(space, moderators = [], { me = null, error = null } = {}) {
    const slug = esc(space.slug);
    const rows = moderators.map((m) => {
        const name = m.username ? `@${m.username}` : (m.display_name || 'this person');
        const self = me && m.subject === me;
        return `<li class="mod-row">${authorHtml(m)}${m.added_at ? ` <span class="muted small">since ${timeTag(m.added_at)}</span>` : ''}
    <form class="inline-form" method="post" action="/forum/${slug}/moderators/remove"><input type="hidden" name="subject" value="${esc(m.subject)}"><button class="btn btn-sm btn-ghost" type="submit"${self ? '' : ` aria-label="Remove ${esc(name)} as a moderator"`}>${self ? 'Step down' : 'Remove'}</button></form></li>`;
    }).join('');
    return `<details class="space-settings" id="moderators"${error ? ' open' : ''}><summary><i class="ovg-fill" data-ov-icon="shield" aria-hidden="true"></i> Moderators (${moderators.length})</summary>
${error ? `<p class="alert alert-error" role="alert">${esc(error)}</p>` : ''}
${rows ? `<ul class="mod-list">${rows}</ul>` : '<p class="muted small">No one moderates this forum yet; discussion staff do.</p>'}
<form class="paste-form" method="post" action="/forum/${slug}/moderators">
  <label class="field"><span>Add a moderator</span><input name="subject" required maxlength="41" placeholder="@username" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
  <div class="form-actions"><button class="btn btn-primary" type="submit">Add moderator</button></div>
</form></details>`;
}

// ── /forum/:space (forum style) ──────────────────────────────────
function forumSpacePage({ space, threads, page, pages, total, user, categories = [], category = null, status = null, origin = null, viewer = {}, children = [], groups = [], chatRoom = '', moderators = [], me = null, modError = null, follow = null }) {
    const filtered = !!(category || status || origin);
    const indexable = space.visibility === 'public' && !space.members_only && !filtered;
    const feedable = space.visibility === 'public' && !space.members_only;
    const href = (o = {}) => f.spaceHref(space.slug, { sort: 'active', category, status, origin, ...o }).replace(/[?&]sort=active/, '').replace(/\?&/, '?').replace(/\?$/, '');
    const chip = (label, h, on) => `<a class="chip${on ? ' active' : ''}" href="${esc(h)}"${on ? ' aria-current="true"' : ''}>${label}</a>`;
    const tags = categories.length ? `<nav class="chips" aria-label="Categories">${chip('All', href({ category: null }), !category)}${categories.map((c) => chip(esc(c.name), href({ category: c.slug }), c.slug === category)).join('')}</nav>` : '';
    const statuses = (space.statuses || []).length ? `<nav class="chips" aria-label="Status">${chip('Any status', href({ status: null }), !status)}${space.statuses.map((st) => chip(esc(f.STATUS_LABELS[st] || st), href({ status: st }), st === status)).join('')}</nav>` : '';
    // Leave agent-made topics out (12-17, M20): ?origin=user, the same filter the API answers.
    const whoNav = `<nav class="chips" aria-label="Who wrote these"><span class="muted small">Written by</span>${chip('Everyone', href({ origin: null }), !origin)}${chip('People only', href({ origin: 'user' }), origin === 'user')}</nav>`;
    // Boards whose topics begin with a comment on the item itself (forum/service.js refuses a new topic there with
    // space.item_threads_only): no composer, and the page says where a topic comes from (UI note #527, 12-11: Around
    // OpenVibe offered New topic and Start the first topic, both of which could only fail).
    const ITEM_BOARDS = { around: 'a public post in the feed', pictures: 'a picture', videos: 'a video', clips: 'a clip', pastes: 'a paste' };
    const itemOf = ITEM_BOARDS[space.slug] || null;
    const start = itemOf
        ? `<span class="muted small">A topic here starts when someone comments on ${itemOf}.</span>`
        : viewer.can_start !== false
        ? `<a class="btn btn-primary" href="/forum/${esc(space.slug)}/new"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> ${space.thread_kind === 'request' ? 'New request' : 'New topic'}</a>`
        : '<span class="muted small">Staff add roadmap items; reply to one to discuss it.</span>';
    const pagerHtml = f.pager((n) => href({ page: n }), page, pages, ['Previous', 'Next']);
    const body = `
<header class="page-head">
  ${crumbs([...trail(space), [space.name, `/forum/${space.slug}`]])}
  <h1>${esc(space.name)}${f.visBadge(space)}${feedable ? ` <a class="rss-link" href="/forum/${esc(space.slug)}/feed.xml" title="RSS feed of ${esc(space.name)}"><i class="ovg-fill" data-ov-icon="rss" aria-hidden="true"></i> RSS</a>` : ''}</h1>
  ${space.description ? `<p class="muted">${esc(space.description)}</p>` : ''}
</header>
${children.length ? `<section class="board-group" aria-label="Child boards">${boardTable(children, 'Child boards')}</section>` : ''}
${chatRoom}
<div class="board-toolbar">${start}${f.followForm(space, follow, `/forum/${space.slug}`)}${user ? '' : ' <span class="muted small">Sign in with your OpenVibe account to post.</span>'}</div>
${tags}${statuses}${whoNav}
<section data-results>
${threads.length ? `<table class="board-table topic-table"><caption class="sr-only">Topics in ${esc(space.name)}</caption>
  <thead><tr><th scope="col" class="topic-icon"><span class="sr-only">Kind</span></th><th scope="col">Topic</th><th scope="col" class="num">Replies</th><th scope="col" class="num">Views</th><th scope="col">Last post</th></tr></thead>
  <tbody>${threads.map((t) => topicRow(t, space)).join('')}</tbody></table>` : filtered ? kit.empty({ icon: 'search', title: 'Nothing here yet', text: 'No topic matches these filters.', action: { href: href({ category: null, status: null }), label: 'See every topic', icon: 'grid' } }) : itemOf ? kit.empty({ icon: 'chat', title: 'No topics yet', text: `A topic here starts the first time someone comments on ${itemOf}; the conversation stays linked to it.`, action: { href: space.slug === 'around' ? '/pulse' : '/', label: space.slug === 'around' ? 'Open the feed' : 'Browse what people shared', icon: 'arrow-right' } }) : viewer.can_start !== false ? kit.empty({ icon: 'chat', title: 'No topics yet', text: 'This forum has no topic yet.', action: { href: `/forum/${esc(space.slug)}/new`, label: space.thread_kind === 'request' ? 'Make the first request' : 'Start the first topic', icon: 'plus' } }) : kit.empty({ icon: 'chat', title: 'Nothing here yet', text: 'No topic has been started here yet.', action: { href: '/forum', label: 'See the other forums', icon: 'grid' } })}
${pagerHtml}
</section>
${viewer.can_moderate ? settingsForm(space, groups) + moderatorsBox(space, moderators, { me, error: modError }) : ''}
<footer class="space-foot"><a class="small" href="/forum/${esc(space.slug)}/log">Moderation log</a></footer>`;
    return renderPage({
        title: `${space.name}${page > 1 ? ` (page ${page})` : ''}`,
        description: `${space.description || `Topics in ${space.name}`} ${plural(total, 'topic', 'topics')} on OpenVibe.Community.`,
        canonicalPath: href({ page }),
        robots: indexable ? 'index,follow' : filtered && space.visibility === 'public' && !space.members_only ? 'noindex,follow' : 'noindex,nofollow',
        active: 'spaces',
        feeds: feedable ? [{ title: `OpenVibe.Community — ${space.name}`, href: `/forum/${space.slug}/feed.xml` }] : [],
        jsonLd: [ld.breadcrumbLd([{ name: 'Home', url: '/' }, { name: 'Forum', url: '/forum' }, { name: space.name, url: `/forum/${space.slug}` }])],
        styles: ['kit.css'],
        body,
    });
}

/** The author's panel beside a post: picture, name, posts, since when, the ratings they get most. */
function authorPanel(p) {
    const a = p.author;
    if (!a) return '<aside class="postbit-author"><span class="postbit-name">Anonymous</span></aside>';
    const pic = mediaW(avatarUrl(a, 96), 160);
    const name = a.display_name || a.username || (a.is_ai ? 'AI' : a.is_system ? 'OpenVibe' : 'Someone');
    const initial = esc(String(name).trim()[0] || '?').toUpperCase();
    const st = p.author_stats;
    return `<aside class="postbit-author">
      ${pic ? `<img class="postbit-avatar" src="${esc(pic)}" alt="" width="64" height="64" loading="lazy">` : `<span class="postbit-avatar postbit-letter" aria-hidden="true">${initial}</span>`}
      <span class="postbit-name">${a.username ? `<a href="https://openvibe.live/@${encodeURIComponent(a.username)}" rel="noopener">${wearName(a, name)}</a>` : wearName(a, name)}</span>
      ${a.is_ai ? '<span class="badge badge-ai" title="Written by AI, not by a person">AI</span>' : a.is_system ? '<span class="badge">OpenVibe</span>' : a.is_relay ? '<span class="badge badge-relay" title="Written on Discord and relayed here">Discord</span>' : a.via && a.via.name ? `<span class="badge badge-via" title="Posted by ${esc(a.via.name)} for this person, with their permission">via ${esc(a.via.name)}</span>` : ''}
      ${st ? `<dl class="postbit-stats"><div><dt>Posts</dt><dd>${num(st.posts)}</dd></div>${monthYear(st.first_post_at) ? `<div><dt>Since</dt><dd>${esc(monthYear(st.first_post_at))}</dd></div>` : ''}</dl>
      ${(st.ratings || []).length ? `<p class="postbit-ratings" aria-label="Ratings received">${st.ratings.map((r) => `<span title="${esc(r.label)}">${r.emoji} ${num(r.count)}</span>`).join(' ')}</p>` : ''}` : ''}
    </aside>`;
}

function postbit(p, n, { base, page, catalogue, canReply, canModerate, counted = false }) {
    if (p.deleted) return `<article class="postbit post-deleted" id="post-${p.id}"><div class="postbit-main"><p class="muted small">#${n} · This post was deleted.</p></div></article>`;
    const quote = canReply ? ` <a class="small" href="${esc(base)}?quote=${Number(p.id)}#reply"><i class="ovg-fill" data-ov-icon="quote" aria-hidden="true"></i> Quote</a>` : '';
    return `<article class="postbit${p.is_opening ? ' post-opening' : ''}" id="post-${p.id}"${viewAttrs('post', p.id, p, counted)}>
    ${authorPanel(p)}
    <div class="postbit-main">
      <header class="postbit-head small muted"><a href="#post-${p.id}">${p.is_opening ? 'Topic' : `Reply #${n - 1}`}</a> · ${esc(fmtDate(p.created_at))}${viewCount('post', p.id, p, counted, { before: ' · ' })}${p.revision > 1 ? ` · <span title="Edited ${esc(fmtDate(p.updated_at))}">edited</span>` : ''}${quote}</header>
      <div class="md" data-ov-emotes>${f.postBody(p)}</div>
      ${f.postImages(p)}
      ${f.pasteCards(p, counted)}
      ${f.reactionBar(p, base, page, catalogue)}
      ${canModerate && !p.is_opening ? f.postModerationForm(base, p) : ''}
    </div>
  </article>`;
}

// ── /forum/:space/:slug (forum style) ──────────────────────────
function forumTopicPage({ achievement = null, space, thread, posts, page, pages, perPage = 50, viewer, user, error = null, draft = '', draftPastes = '', categories = [], attachmentsEnabled = false, kept = [], reactions = [], crosspost = null, undoId = null, follow = null, openView = null, train = true, mentionsLd = [] }) {
    const base = `/forum/${space.slug}/${thread.slug}`;
    const opening = posts.find((p) => p.is_opening) || null;
    const gated = !!(space.members_only || thread.members_only);
    const indexable = space.visibility === 'public' && !gated;
    const first = (page - 1) * perPage;
    const replyBlock = viewer.can_reply
        ? `<form class="paste-form reply-form" method="post" action="${esc(base)}/reply" id="reply" data-ovc-compose data-ovc-skin="classic" data-ovc-preset="comment" data-ovc-user="${esc(JSON.stringify({ display_name: user.display_name || user.username || 'you' }))}">
    <h2 class="h3">Reply</h2>
    ${error ? `<p class="alert alert-error" role="alert">${esc(error)}</p>` : ''}
    <label class="field"><span class="sr-only">Your reply (Markdown)</span><textarea name="body" rows="7" maxlength="40000" required placeholder="Say it, own it.">${esc(draft)}</textarea></label>
    ${f.imageField(attachmentsEnabled, space, kept)}
    ${f.pasteField(draftPastes)}
    <div class="form-actions"><button class="btn btn-primary" type="submit"><i class="ovg-fill" data-ov-icon="reply" aria-hidden="true"></i> Post reply</button><span class="muted small">**bold**, *italic*, \`code\`, &gt; quotes, [links](https://…)</span></div>
  </form>`
        : thread.locked ? '<p class="alert">This topic is locked.</p>'
            : !user ? `<p class="alert"><a href="/auth/login?next=${encodeURIComponent(base)}">Sign in with your OpenVibe account</a> to reply.</p>` : '';
    const pagerHtml = f.pager((n) => `${base}${n > 1 ? `?page=${n}` : ''}`, page, pages, ['Previous', 'Next']);
    const labels = labelsUi.inForce(thread);
    const labelBox = f.labelsBox(base, thread, viewer);
    const counted = threadCounted(thread, space);
    const body = `
<article class="thread forum-topic">
  ${crumbs([...trail(space), [space.name, `/forum/${space.slug}`], [ld.clean(thread.title, 60), base]])}
  <header class="thread-head">
    ${space.votes === false ? '' : f.voteForm(base, thread, viewer)}
    <div>
      <h1>${thread.pinned ? '<i class="ovg-fill" data-ov-icon="tack" title="Pinned" aria-hidden="true"></i><span class="sr-only">Pinned</span> ' : ''}${thread.locked ? '<i class="ovg-fill" data-ov-icon="lock" title="Locked" aria-hidden="true"></i><span class="sr-only">Locked</span> ' : ''}${esc(thread.title)}${f.vipBadge(thread)}</h1>
      ${thread.status || thread.category ? `<p class="thread-tags">${f.statusBadge(thread)}${f.categoryBadge(thread, space)}</p>` : ''}
      ${labelsUi.chips(labels)}
      <p class="small muted">${plural(thread.reply_count, 'reply', 'replies')}${viewCount('thread', thread.id, thread, counted, { standalone: true, before: ' · ' })} · <a class="rss-link" href="${esc(base)}/feed.xml" title="This thread's replies as an RSS feed"><i class="ovg-fill" data-ov-icon="rss" aria-hidden="true"></i> RSS</a> ${kit.askAgent({ text: `About the forum thread “${thread.title}” (${config.baseUrl}${base}): ` })}</p>
    </div>
  </header>
  ${require('./achievement').render(achievement)}
  ${f.crosspostBlock(crosspost, base)}
  <div class="thread-tools">${f.followForm(space, follow, base)}${f.modActions({ base, space, thread, viewer, categories })}</div>
  ${labelBox}
  ${pagerHtml}
${undoId ? `<form class="comment-undo" id="posts" method="post" action="${esc(base)}/post/${esc(undoId)}/restore" role="status"><span>Reply deleted.</span><button type="submit" class="btn btn-sm btn-primary">Undo</button><small>You can bring it back for two minutes.</small></form>` : ''}
  <div class="postbits"${labelsUi.attrs(labels, { owner: thread.author && thread.author.subject, opened: true })}>${posts.map((p, i) => postbit(p, first + i + 1, { base, page, catalogue: reactions, canReply: viewer.can_reply, canModerate: viewer.can_moderate, counted })).join('\n')}</div>
  ${pagerHtml}
  ${page === pages ? replyBlock : `<p class="muted"><a href="${esc(base)}?page=${pages}#reply">Go to the last page to reply</a></p>`}
</article>`;
    const description = gated ? `A topic for VIP members in ${space.name} on OpenVibe.Community.` : (ld.clean(opening ? markdownToText(opening.body_markdown, 200) : thread.title, 200) || thread.title);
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

/** Moderators: a new space (either style), no JS. */
function newSpacePage({ groups = [], error = null, values = {} }) {
    const opt = (v, label, on) => `<option value="${esc(v)}"${on ? ' selected' : ''}>${esc(label)}</option>`;
    const body = `
<header class="page-head">
  ${crumbs([['Home', '/'], ['Forum', '/forum'], ['New forum', '/forum/new']])}
  <h1>New forum</h1>
  <p class="muted">A classic forum reads like a message board: the newest reply on top, author panels and quotes. A feed forum ranks posts by votes, like a subreddit. You can change the style later.</p>
</header>
<form class="paste-form" method="post" action="/forum/new">
  ${error ? `<p class="alert alert-error" role="alert">${esc(error)}</p>` : ''}
  <label class="field"><span>Name</span><input name="name" required minlength="2" maxlength="60" value="${esc(values.name || '')}"></label>
  <label class="field"><span>Address (/forum/…)</span><input name="slug" required pattern="[a-z0-9][a-z0-9-]{1,39}" maxlength="40" value="${esc(values.slug || '')}" placeholder="music"></label>
  <label class="field"><span>Description</span><input name="description" maxlength="300" value="${esc(values.description || '')}"></label>
  <label class="field"><span>Style</span><select name="style">${opt('forum', 'Classic', values.style !== 'feed')}${opt('feed', 'Feed', values.style === 'feed')}</select></label>
  <label class="check"><input type="checkbox" name="votes" value="1"${values.votes ? ' checked' : ''}> Up and down votes</label>
  <label class="check"><input type="checkbox" name="reactions" value="1"${values.reactions !== false ? ' checked' : ''}> Ratings on posts</label>
  <label class="field"><span>Group on the board index</span><select name="group">${opt('', 'None', !values.group)}${groups.map((g) => opt(g.slug, g.name, values.group === g.slug)).join('')}</select></label>
  <div class="form-actions"><button class="btn btn-primary" type="submit">Create forum</button></div>
</form>`;
    return renderPage({ title: 'New forum', canonicalPath: '/forum/new', robots: 'noindex,nofollow', active: 'spaces', footerVariant: 'compact', body });
}

/** "Discuss in a space": pick where a paste should be talked about; each space's new-topic form attaches it. */
function discussPage({ groups = [], paste = '', title = '', draftBody = '', user }) {
    const params = new URLSearchParams();
    if (paste) params.set('paste', paste);
    if (title) params.set('title', title);
    if (draftBody) params.set('body', draftBody);
    const q = params.size ? `?${params}` : '';
    const body = `
<header class="page-head">
  ${crumbs([['Home', '/'], ['Forum', '/forum'], ['Discuss', '/forum/discuss']])}
  <h1>Discuss${paste ? ' this paste' : ''} in the forum</h1>
  <p class="muted">Pick a forum. Its new-topic form opens with ${paste ? `the paste <a href="/p/${esc(paste)}">${esc(paste)}</a>` : title || draftBody ? 'your draft text' : 'your paste'}${title || draftBody ? ' filled in; edit it before posting.' : ' attached.'}</p>
  ${user ? '' : `<p class="alert"><a href="/auth/login?next=${encodeURIComponent(`/forum/discuss${q}`)}">Sign in with your OpenVibe account</a> to start a topic.</p>`}
</header>
${groups.map((g) => `<section class="board-group"><h2 class="board-group-h">${esc(g.name)}</h2><ul class="discuss-list">${g.spaces.filter((sp) => sp.thread_kind !== 'roadmap').map((sp) => `<li><a class="btn" href="/forum/${esc(sp.slug)}/new${q}">${esc(sp.name)}</a> <span class="muted small">${esc(sp.description || '')}</span></li>`).join('')}</ul></section>`).join('')}`;
    return renderPage({ title: 'Discuss in the forum', canonicalPath: '/forum/discuss', robots: 'noindex,follow', active: 'spaces', footerVariant: 'compact', body });
}

module.exports = { boardIndexPage, forumSpacePage, forumTopicPage, newSpacePage, settingsForm, moderatorsBox, discussPage };
