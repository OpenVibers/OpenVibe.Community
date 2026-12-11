-- phase: expand
-- Around OpenVibe (12-11, the owner: "the feed also, you should be able to comment on things … interconnected with
-- the openvibe.community and the forum … when someone actually posts on something, it'll actually make … a thread …
-- in the old forum style"): the board where every other public feed item's discussion lives (a blog post, a news
-- story, a stream, a deal, a game …), beside Pictures, Videos, Clips and Pastes. A comment on the item and a reply in
-- the thread are the same post, as on the other item boards.
INSERT INTO spaces (slug, name, description, visibility, created_by, style, votes, reactions, group_id, position, thread_kind)
SELECT 'around', 'Around OpenVibe', 'Talk about posts, stories, streams, deals and games from across OpenVibe.', 'public', 'system:comments-forum',
  'forum', 0, 0, g.id, 0, 'discussion'
FROM space_groups g
WHERE g.slug = 'openvibe-items'
ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
  visibility = 'public', style = 'forum', votes = 0, reactions = 0, group_id = EXCLUDED.group_id, position = EXCLUDED.position;
