-- Small index over messages that are not finished yet, so the reconciler can find stuck ones
-- without scanning millions of delivered messages.
CREATE INDEX messages_open_idx ON messages (status, created_at)
  WHERE status IN ('queued', 'sending', 'submitted');
