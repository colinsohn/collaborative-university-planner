-- Phase 3 Month 3: user privacy/retention preferences and retention-hygiene indexes.

CREATE TABLE IF NOT EXISTS privacy_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  session_retention_days INTEGER NOT NULL DEFAULT 365 CHECK (session_retention_days BETWEEN 7 AND 1095),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_tokens_expires_idx
  ON auth_tokens (expires_at);

CREATE INDEX IF NOT EXISTS group_invitations_responded_idx
  ON group_invitations (status, responded_at)
  WHERE status <> 'pending';
