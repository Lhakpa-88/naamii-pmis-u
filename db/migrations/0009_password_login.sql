-- NAAMII PMIS — sign-in with user ID (e-mail) and password  (PMIS_AUTH_MODE=password)
--
-- Passwords are never stored: only a salted scrypt hash, computed by the web
-- application, in a table the web application's database role cannot read.
-- Everything goes through SECURITY DEFINER functions (created in
-- 0011_no_extensions.sql), which
--   * lock an account for 15 minutes after 5 wrong passwords,
--   * let only an administrator, or the user themself, set a password,
--   * record every password change in the audit log (never the password).

CREATE TABLE user_credentials (
  user_id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  password_hash   text NOT NULL,
  must_change     boolean NOT NULL DEFAULT true,   -- set by an administrator → user must choose their own
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  password_set_at timestamptz NOT NULL DEFAULT now(),
  last_login_at   timestamptz
);
-- RLS on with no policy and no GRANT: pmis_app can neither read nor write this table directly.
ALTER TABLE user_credentials ENABLE ROW LEVEL SECURITY;

-- For the Users & Roles page: password state per user (administrators only; never the hash).
CREATE OR REPLACE FUNCTION app.password_status()
RETURNS TABLE (user_id uuid, has_password boolean, must_change boolean, locked boolean, last_login_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT k.user_id, true, k.must_change, (k.locked_until IS NOT NULL AND k.locked_until > now()), k.last_login_at
  FROM user_credentials k WHERE app.is_admin()
$$;

GRANT EXECUTE ON FUNCTION app.password_status() TO pmis_app;
