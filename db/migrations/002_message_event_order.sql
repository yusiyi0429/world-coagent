ALTER TABLE messages ADD COLUMN event_seq BIGINT;
ALTER TABLE tool_calls ADD COLUMN event_seq BIGINT;
CREATE INDEX messages_conversation_event_seq ON messages (conversation_id, event_seq, id);
CREATE INDEX events_scoped_turn ON events (meeting_id, (payload #>> '{scope,conversationId}'), (payload ->> 'turnId'), seq)
  WHERE payload ? 'scope';
