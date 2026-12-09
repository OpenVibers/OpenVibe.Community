-- phase: expand
-- Follow a forum (plan AD.43 §9.3; Codex's walk 12-08: "no in-site forum Follow"). A person who follows a forum hears of
-- each new topic in it through the network's notifications (server/forum/follows.js). One row per person per forum.
CREATE TABLE forum_follows (
    space_id bigint NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    subject_id text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (space_id, subject_id)
);
CREATE INDEX forum_follows_subject ON forum_follows (subject_id);
