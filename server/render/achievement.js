'use strict';
const { isAchievementRef } = require('../comments/achievement-refs');
const { escapeHtml: esc } = require('./highlight');
/** The card for `ref`, only from Network's card for that same item (its id is f:<service>:<type>:<id>); never relabelled. */
function cardOf(ref, item) {
    if (!item || !isAchievementRef(ref) || !item.achievements?.length) return null;
    const id = `f:${ref.service}:${ref.type}:${ref.id}`;
    if (item.card_id !== id) return null;
    return { id, kind: ref.service === 'quest' ? 'quest' : item.kind || 'update', site: ref.service, site_name: item.site_name || ref.service,
        subject: item.subject, actor: { name: item.maker || 'A member' }, at: item.at,
        title: item.title, text: '', url: item.url, media: null, counts: {}, achievements: item.achievements };
}
function render(card) {
    if (!card) return '';
    return `<section data-ov-achievement-card="${esc(JSON.stringify(card))}"><h2>${esc(card.kind === 'quest' ? `${card.actor.name} finished ${card.achievements.length === 1 ? 'a quest' : `${card.achievements.length} quests`}` : `${card.actor.name} · ${card.title}`)}</h2><ul>${card.achievements.map((a) => `<li><strong>${esc(a.title)}</strong> · ${esc(a.rewards.join(' · '))} <a href="${esc(a.url)}">${card.kind === 'quest' ? 'Try it' : 'View'}</a></li>`).join('')}</ul></section>`;
}
module.exports = { cardOf, render };
