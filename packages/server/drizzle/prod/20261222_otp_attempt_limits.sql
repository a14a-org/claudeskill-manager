-- Apply before deploying the server version that limits login code guesses.
-- Additive: the previous server version keeps working on this schema.

ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  key text PRIMARY KEY,
  count integer NOT NULL,
  reset_at timestamp NOT NULL
);
