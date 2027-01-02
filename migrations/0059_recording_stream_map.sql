-- phase: expand
-- Retain the stream id from Media's recording-ready metadata, even after the recording is gone.
ALTER TABLE recording_audience ADD COLUMN stream_id text COLLATE "C";
CREATE INDEX idx_recording_audience_stream ON recording_audience(stream_id) WHERE stream_id IS NOT NULL;
