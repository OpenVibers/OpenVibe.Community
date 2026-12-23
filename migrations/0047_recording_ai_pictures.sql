-- phase: expand
-- A recording's AI pictures follow the recording (server/pastes/recording-pictures.js). What Media last said about
-- each Live recording (Media's change time orders a late or repeated event), and per paste the audience set by hand
-- (a recording never makes a picture more public than that) and the audience this follow last set.
CREATE TABLE recording_audience (
    vod_id text COLLATE "C" PRIMARY KEY,
    audience text COLLATE "C" NOT NULL CHECK(audience IN ('public', 'link', 'private', 'deleted')),
    changed_at text COLLATE "C" NOT NULL,
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
ALTER TABLE pastes ADD COLUMN hand_audience text COLLATE "C";
ALTER TABLE pastes ADD COLUMN followed_audience text COLLATE "C";
