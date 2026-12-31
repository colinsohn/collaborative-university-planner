-- Phase 3 Month 2: study groups, invitations, group study sessions with btree_gist non-overlap,
-- and explicit consent-gated calendar export preferences.

CREATE TABLE IF NOT EXISTS study_groups (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id UUID NOT NULL REFERENCES study_groups(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);

CREATE INDEX IF NOT EXISTS group_members_user_idx ON group_members (user_id, joined_at);

CREATE TABLE IF NOT EXISTS group_invitations (
  id UUID PRIMARY KEY,
  group_id UUID NOT NULL REFERENCES study_groups(id) ON DELETE CASCADE,
  invited_email TEXT NOT NULL CHECK (length(trim(invited_email)) BETWEEN 3 AND 254),
  invited_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS group_invitations_pending_unique
  ON group_invitations (group_id, invited_email)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS group_invitations_email_status_idx
  ON group_invitations (invited_email, status, created_at);

CREATE TABLE IF NOT EXISTS group_sessions (
  id BIGSERIAL PRIMARY KEY,
  group_id UUID NOT NULL REFERENCES study_groups(id) ON DELETE CASCADE,
  created_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  start_ms BIGINT NOT NULL CHECK (start_ms >= 0),
  end_ms BIGINT NOT NULL CHECK (end_ms > start_ms),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Half-open interval [start_ms, end_ms) non-overlap invariant per study group.
  CONSTRAINT group_sessions_no_overlap_per_group
    EXCLUDE USING gist (
      group_id WITH =,
      int8range(start_ms, end_ms, '[)') WITH &&
    )
);

CREATE INDEX IF NOT EXISTS group_sessions_group_start_idx
  ON group_sessions (group_id, start_ms, id);

CREATE TABLE IF NOT EXISTS calendar_export_consents (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  ical_export_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  include_group_sessions BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
