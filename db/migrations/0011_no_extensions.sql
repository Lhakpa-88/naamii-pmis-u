-- NAAMII PMIS — run on a plain PostgreSQL, with no extension libraries
--
-- The schema used two PostgreSQL extensions: citext (case-insensitive e-mail)
-- and pgcrypto (bcrypt password hashing). Both are separate, unsigned library
-- files, and locked-down Windows PCs (Smart App Control / Application Control)
-- refuse to load them — which stops sign-in entirely. PMIS now needs neither:
--   * e-mail is plain text, stored lower-case, unique on lower(email);
--   * passwords are hashed in the web application (scrypt, Node's built-in
--     crypto) and the database stores and guards the resulting hash.
--
-- Migrations 0001–0010 were edited so a NEW database never creates the
-- extensions. This migration converts a database that was created before that
-- change, and (re)creates every affected function in its final form. It is
-- safe to run on either.

-- ---------------------------------------------------------------------------
-- 1. Functions that mention the old types or pgcrypto: drop, recreated below.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS app.password_login(text, text);
DROP FUNCTION IF EXISTS app.change_own_password(text, text);
DROP FUNCTION IF EXISTS app.admin_set_password(uuid, text);
DROP FUNCTION IF EXISTS app.store_password(uuid, text, boolean);
DROP FUNCTION IF EXISTS app.dev_login(text);
DROP FUNCTION IF EXISTS app.dev_accounts();
DROP FUNCTION IF EXISTS app.session_user(uuid);
DROP FUNCTION IF EXISTS app.demo_accounts();
DROP FUNCTION IF EXISTS app.resolve_user(text, text);

-- ---------------------------------------------------------------------------
-- 2. E-mail: citext → text, lower-case, unique regardless of case.
--    (citext is stored exactly like text, so the conversion needs no library.)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email' AND udt_name = 'citext') THEN
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key;
    ALTER TABLE users ALTER COLUMN email TYPE text USING email::text;
  END IF;
END $$;
ALTER TABLE users DISABLE TRIGGER USER;          -- a pure normalisation: no audit rows, no guard
UPDATE users SET email = lower(btrim(email)) WHERE email <> lower(btrim(email));
ALTER TABLE users ENABLE TRIGGER USER;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_key ON users (lower(email));

-- ---------------------------------------------------------------------------
-- 3. Passwords: bcrypt hashes made by pgcrypto can no longer be checked.
--    Demo accounts (reserved .test domain) get the demo password back in the
--    new format; any other account must be given a new password by an
--    administrator (Users & Roles), which is the normal reset path.
-- ---------------------------------------------------------------------------
UPDATE user_credentials k
   SET password_hash = 'scrypt$16384$8$1$YXd94mGNmrhBU+tb+SGOMQ==$/VIANbLGTO15fVOh60ptE8ivq0hnVKlbQQTjIzFCQh0=',  -- demo password, see db/seed/demo.sql
       must_change = false, failed_attempts = 0, locked_until = NULL
  FROM users u
 WHERE u.id = k.user_id AND k.password_hash LIKE '$2%' AND u.email LIKE '%@naamii-demo.test';
DELETE FROM user_credentials WHERE password_hash LIKE '$2%';

DROP EXTENSION IF EXISTS citext;
DROP EXTENSION IF EXISTS pgcrypto;   -- gen_random_uuid() is built into PostgreSQL 13+

-- ---------------------------------------------------------------------------
-- 4. Identity functions (unchanged behaviour, plain text e-mail)
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.resolve_user(p_email text, p_entra_oid text DEFAULT NULL)
RETURNS TABLE (id uuid, email text, name text, role user_role, lab_id uuid, entra_object_id text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  RETURN QUERY
  SELECT u.id, u.email, u.name, u.role, u.lab_id, u.entra_object_id
  FROM users u
  WHERE u.active
    AND ((p_entra_oid IS NOT NULL AND u.entra_object_id = p_entra_oid)
         OR (p_email IS NOT NULL AND lower(u.email) = lower(btrim(p_email))))
  ORDER BY (u.entra_object_id = p_entra_oid) DESC NULLS LAST
  LIMIT 1;
END $$;

CREATE FUNCTION app.demo_accounts()
RETURNS TABLE (id uuid, email text, name text, role user_role, lab_id uuid, lab_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT u.id, u.email, u.name, u.role, u.lab_id, l.name
  FROM users u LEFT JOIN labs l ON l.id = u.lab_id
  WHERE u.active AND u.email LIKE '%@naamii-demo.test'
    AND (u.id IN ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002',
                  '20000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000005',
                  '20000000-0000-4000-8000-000000000006','20000000-0000-4000-8000-000000000007')
         OR u.id::text NOT LIKE '20000000-0000-4000-8000-%')   -- added through Users & Roles, not seeded
  ORDER BY array_position(ARRAY['ed','pi','project_lead','admin']::user_role[], u.role), u.name
$$;

CREATE FUNCTION app.session_user(p_user_id uuid)
RETURNS TABLE (id uuid, email text, name text, role user_role, lab_id uuid, must_change boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT u.id, u.email, u.name, u.role, u.lab_id, COALESCE(k.must_change, false)
  FROM users u LEFT JOIN user_credentials k ON k.user_id = u.id
  WHERE u.id = p_user_id AND u.active
$$;

CREATE FUNCTION app.dev_accounts()
RETURNS TABLE (shortcut text, id uuid, name text, role user_role, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT DISTINCT ON (u.role)
         CASE u.role WHEN 'admin' THEN 'Admin' WHEN 'pi' THEN 'PI' WHEN 'project_lead' THEN 'PM' WHEN 'ed' THEN 'ED' END,
         u.id, u.name, u.role, u.email
  FROM users u
  WHERE u.active
  ORDER BY u.role, u.created_at, u.email
$$;

CREATE FUNCTION app.dev_login(p_user_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT id FROM (
    SELECT a.id, 1 AS pref FROM app.dev_accounts() a WHERE lower(a.shortcut) = lower(btrim(p_user_id))
    UNION ALL
    SELECT u.id, 2 FROM users u WHERE u.active AND lower(u.email) = lower(btrim(p_user_id))
  ) hit ORDER BY pref LIMIT 1
$$;

-- ---------------------------------------------------------------------------
-- 5. Password functions. The web application computes and checks the scrypt
--    hash; the database stores it, decides who may set it, counts wrong
--    attempts, locks the account and audits every change.
--    user_credentials itself stays unreadable to the application role.
-- ---------------------------------------------------------------------------

-- Step 1 of sign-in: the stored hash for a user ID (no row when unknown or inactive).
CREATE FUNCTION app.login_lookup(p_email text)
RETURNS TABLE (user_id uuid, password_hash text, locked boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT u.id, k.password_hash, (k.locked_until IS NOT NULL AND k.locked_until > now())
  FROM users u JOIN user_credentials k ON k.user_id = u.id
  WHERE u.active AND lower(u.email) = lower(btrim(p_email))
$$;

-- Step 2 of sign-in: record whether the password matched. 5 misses lock the account for 15 minutes.
--   status: ok | invalid | locked
CREATE FUNCTION app.login_result(p_user_id uuid, p_ok boolean)
RETURNS TABLE (must_change boolean, status text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, app AS $$
DECLARE
  c record;
BEGIN
  SELECT k.must_change, k.failed_attempts, k.locked_until INTO c
  FROM user_credentials k JOIN users u ON u.id = k.user_id
  WHERE k.user_id = p_user_id AND u.active
  FOR UPDATE OF k;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'invalid'::text;
    RETURN;
  END IF;
  IF c.locked_until IS NOT NULL AND c.locked_until > now() THEN
    RETURN QUERY SELECT false, 'locked'::text;      -- even the right password, while locked
    RETURN;
  END IF;
  IF p_ok THEN
    UPDATE user_credentials k SET failed_attempts = 0, locked_until = NULL, last_login_at = now() WHERE k.user_id = p_user_id;
    RETURN QUERY SELECT c.must_change, 'ok'::text;
    RETURN;
  END IF;
  UPDATE user_credentials k
     SET failed_attempts = CASE WHEN c.failed_attempts + 1 >= 5 THEN 0 ELSE c.failed_attempts + 1 END,
         locked_until    = CASE WHEN c.failed_attempts + 1 >= 5 THEN now() + interval '15 minutes' ELSE NULL END
   WHERE k.user_id = p_user_id;
  RETURN QUERY SELECT false, CASE WHEN c.failed_attempts + 1 >= 5 THEN 'locked' ELSE 'invalid' END;
END $$;

-- Internal: store a password hash and audit the change (never the hash itself).
CREATE FUNCTION app.store_password_hash(p_user_id uuid, p_hash text, p_must_change boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  IF p_hash IS NULL OR p_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Za-z0-9+/=]{16,}\$[A-Za-z0-9+/=]{40,}$' THEN
    RAISE EXCEPTION 'Not a password hash' USING ERRCODE = '23514', CONSTRAINT = 'password_hash_format';
  END IF;
  INSERT INTO user_credentials (user_id, password_hash, must_change)
  VALUES (p_user_id, p_hash, p_must_change)
  ON CONFLICT (user_id) DO UPDATE
    SET password_hash = EXCLUDED.password_hash, must_change = EXCLUDED.must_change,
        failed_attempts = 0, locked_until = NULL, password_set_at = now();
  INSERT INTO audit_log (actor_user_id, actor_role, action, entity, entity_id, after)
  VALUES (app.current_user_id(), session_user, 'PASSWORD_SET', 'user_credentials', p_user_id::text,
          jsonb_build_object('must_change', p_must_change));
END $$;
REVOKE ALL ON FUNCTION app.store_password_hash(uuid, text, boolean) FROM PUBLIC;

-- Administrator sets or resets someone's password (the person must then choose their own).
CREATE FUNCTION app.admin_set_password(p_user_id uuid, p_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  IF app.is_admin() IS NOT TRUE THEN
    RAISE EXCEPTION 'Only an administrator may set another user''s password' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id) THEN
    RAISE EXCEPTION 'Unknown user' USING ERRCODE = '23503';
  END IF;
  -- An administrator resetting their own password need not be forced to change it again.
  PERFORM app.store_password_hash(p_user_id, p_hash, p_user_id <> app.current_user_id());
END $$;

-- The signed-in user's own hash, so the application can check their current password.
CREATE FUNCTION app.own_password_hash() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT k.password_hash FROM user_credentials k JOIN users u ON u.id = k.user_id
  WHERE k.user_id = app.current_user_id() AND u.active
$$;

-- The signed-in user replaces their own password (the application has checked the current one).
CREATE FUNCTION app.set_own_password(p_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = app.current_user_id() AND active) THEN
    RAISE EXCEPTION 'Not signed in' USING ERRCODE = '42501';
  END IF;
  PERFORM app.store_password_hash(app.current_user_id(), p_hash, false);
END $$;

GRANT EXECUTE ON FUNCTION app.resolve_user(text, text), app.demo_accounts(), app.session_user(uuid),
                          app.dev_accounts(), app.dev_login(text),
                          app.login_lookup(text), app.login_result(uuid, boolean),
                          app.admin_set_password(uuid, text), app.own_password_hash(), app.set_own_password(text)
  TO pmis_app;
