-- NAAMII PMIS — staff directory and the Operations unit
--
-- 1. staff: one row per person employed or engaged by the organisation, whether
--    they sit in a lab or in a support unit (Operations). A PI or Project Lead
--    sees who is on their team, in what position, and until when the contract
--    runs. Pay stays where it was: in project_team_compensation (Admin + ED).
-- 2. Team members of a project are linked to their staff record by name.
-- 3. operations_financials: the institutional (non-project) budget and
--    spending, by budget line and month. Admin + ED only.
-- 4. annual_accounts: headline figures of the audited annual accounts.

-- ---------------------------------------------------------------------------
-- 1. Staff
-- ---------------------------------------------------------------------------
-- Compare names without titles, case, punctuation or spaces, so that
-- "Dr. Asha  Rai" in a staff plan finds "Asha Rai" in the staff list and
-- "Anil G.C." finds "Anil GC".
CREATE FUNCTION app.name_key(p text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(
           regexp_replace(lower(coalesce(p, '')), '^\s*((dr|mr|mrs|ms|miss|prof|er)(\.\s*|\s+))+', ''),
           '[^a-z0-9]+', '', 'g')
$$;

CREATE TABLE staff (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (btrim(name) <> ''),
  position        text,
  employment_type text,                                   -- full-time, part-time, intern, consultant ... (open set)
  lab_id          uuid REFERENCES labs(id) ON DELETE SET NULL,
  unit            text,                                   -- for people outside a lab, e.g. 'Operations'
  joined_on       date,
  contract_end    date,                                   -- NULL = open-ended or not recorded
  supervisor_name text,                                   -- as written in the source
  supervisor_id   uuid REFERENCES staff(id) ON DELETE SET NULL,  -- resolved from supervisor_name
  email           text,
  active          boolean NOT NULL DEFAULT true,
  notes           text,
  -- provenance
  source_file     text,
  source_sheet    text,
  source_row      integer,
  source_modified timestamptz,
  imported_at     timestamptz,
  import_status   import_status,
  import_run_id   uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (contract_end IS NULL OR joined_on IS NULL OR contract_end >= joined_on)
);
CREATE UNIQUE INDEX staff_name_key ON staff (app.name_key(name));
CREATE INDEX staff_lab_idx ON staff(lab_id);

ALTER TABLE project_team_members ADD COLUMN staff_id uuid REFERENCES staff(id) ON DELETE SET NULL;
CREATE INDEX project_team_members_staff_idx ON project_team_members(staff_id);

-- Keep the links right whichever side is entered first. Definer rights: the
-- person saving a team member may not be allowed to read the whole staff list.
CREATE FUNCTION app.team_member_link_staff() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  NEW.staff_id := (SELECT s.id FROM staff s WHERE app.name_key(s.name) = app.name_key(NEW.person_name));
  RETURN NEW;
END $$;
CREATE TRIGGER project_team_members_link_staff BEFORE INSERT OR UPDATE OF person_name ON project_team_members
  FOR EACH ROW EXECUTE FUNCTION app.team_member_link_staff();

CREATE FUNCTION app.staff_resolve_supervisor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  NEW.supervisor_id := CASE WHEN NEW.supervisor_name IS NULL THEN NULL
    ELSE (SELECT s.id FROM staff s WHERE app.name_key(s.name) = app.name_key(NEW.supervisor_name) AND s.id <> NEW.id) END;
  RETURN NEW;
END $$;
CREATE TRIGGER staff_resolve_supervisor BEFORE INSERT OR UPDATE OF supervisor_name ON staff
  FOR EACH ROW EXECUTE FUNCTION app.staff_resolve_supervisor();

CREATE FUNCTION app.staff_relink() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, app AS $$
BEGIN
  UPDATE project_team_members m SET staff_id = NEW.id
   WHERE app.name_key(m.person_name) = app.name_key(NEW.name) AND m.staff_id IS DISTINCT FROM NEW.id;
  UPDATE staff s SET supervisor_id = NEW.id
   WHERE app.name_key(s.supervisor_name) = app.name_key(NEW.name) AND s.id <> NEW.id AND s.supervisor_id IS DISTINCT FROM NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER staff_relink AFTER INSERT OR UPDATE OF name ON staff
  FOR EACH ROW EXECUTE FUNCTION app.staff_relink();

CREATE TRIGGER staff_touch BEFORE UPDATE ON staff FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER staff_audit AFTER INSERT OR UPDATE OR DELETE ON staff FOR EACH ROW EXECUTE FUNCTION app.audit_trigger();

-- Who sees whom:
--   Admin / ED    → everyone
--   PI            → the people of their own lab(s)
--   anyone        → people who are on the team of a project they can see
-- (project_team_members is itself filtered by its policy, so the last line
--  follows project visibility exactly.) Support-unit staff who are on no
--  project team are visible to Admin and ED only.
ALTER TABLE staff ENABLE ROW LEVEL SECURITY;
CREATE POLICY staff_select ON staff FOR SELECT USING (
     app.is_org_wide()
  OR (app.current_user_role() = 'pi' AND lab_id IN (SELECT app.user_lab_ids()))
  OR EXISTS (SELECT 1 FROM project_team_members m WHERE m.staff_id = staff.id)
);
CREATE POLICY staff_admin_write ON staff FOR ALL USING (app.is_admin()) WITH CHECK (app.is_admin());

GRANT SELECT, INSERT, UPDATE, DELETE ON staff TO pmis_app, pmis_etl;
GRANT EXECUTE ON FUNCTION app.name_key(text) TO pmis_app, pmis_etl;

-- ---------------------------------------------------------------------------
-- 2. Operations: the institutional (non-project) budget and spending
-- ---------------------------------------------------------------------------
-- One row per budget line per month. Budget and Actual are separate facts, as
-- on projects. kind = 'income' is money that funds operations (overhead
-- recovered from projects, interest); everything else is 'expense'.
CREATE TABLE operations_financials (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  line             text NOT NULL CHECK (btrim(line) <> ''),
  financial_period date NOT NULL CHECK (extract(day FROM financial_period) = 1),
  fiscal_year      text,
  category         text,
  kind             text NOT NULL DEFAULT 'expense' CHECK (kind IN ('expense', 'income')),
  budget           numeric(18,2) NOT NULL DEFAULT 0,
  actual           numeric(18,2) NOT NULL DEFAULT 0,
  currency         char(3) NOT NULL DEFAULT 'NPR',
  notes            text,
  -- provenance
  source_file      text,
  source_sheet     text,
  source_row       integer,
  source_modified  timestamptz,
  imported_at      timestamptz,
  import_status    import_status,
  import_run_id    uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (line, financial_period)
);
CREATE INDEX operations_financials_period_idx ON operations_financials(financial_period);

-- Headline figures of the organisation's annual accounts (audited statements),
-- shown as context beside the operations budget. One row per fiscal year per line.
CREATE TABLE annual_accounts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fiscal_year   text NOT NULL CHECK (btrim(fiscal_year) <> ''),
  line          text NOT NULL CHECK (btrim(line) <> ''),
  section       text NOT NULL DEFAULT 'other' CHECK (section IN ('income', 'expenditure', 'result', 'funds', 'other')),
  amount        numeric(18,2) NOT NULL,
  currency      char(3) NOT NULL DEFAULT 'NPR',
  audited       boolean NOT NULL DEFAULT true,
  notes         text,
  -- provenance
  source_file   text,
  source_sheet  text,
  source_row    integer,
  imported_at   timestamptz,
  import_status import_status,
  import_run_id uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (fiscal_year, line)
);

CREATE TRIGGER operations_financials_touch BEFORE UPDATE ON operations_financials FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER annual_accounts_touch       BEFORE UPDATE ON annual_accounts       FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
CREATE TRIGGER operations_financials_audit AFTER INSERT OR UPDATE OR DELETE ON operations_financials FOR EACH ROW EXECUTE FUNCTION app.audit_trigger();
CREATE TRIGGER annual_accounts_audit       AFTER INSERT OR UPDATE OR DELETE ON annual_accounts       FOR EACH ROW EXECUTE FUNCTION app.audit_trigger();

-- Institution-level money: Finance & Operations and the Executive Director only.
ALTER TABLE operations_financials ENABLE ROW LEVEL SECURITY;
ALTER TABLE annual_accounts       ENABLE ROW LEVEL SECURITY;
CREATE POLICY operations_financials_select ON operations_financials FOR SELECT USING (app.is_org_wide());
CREATE POLICY operations_financials_admin_write ON operations_financials FOR ALL USING (app.is_admin()) WITH CHECK (app.is_admin());
CREATE POLICY annual_accounts_select ON annual_accounts FOR SELECT USING (app.is_org_wide());
CREATE POLICY annual_accounts_admin_write ON annual_accounts FOR ALL USING (app.is_admin()) WITH CHECK (app.is_admin());

GRANT SELECT, INSERT, UPDATE, DELETE ON operations_financials, annual_accounts TO pmis_app, pmis_etl;

-- ---------------------------------------------------------------------------
-- 3. Team members with the staff record attached (position, contract, supervisor)
-- ---------------------------------------------------------------------------
-- New columns go at the end: CREATE OR REPLACE VIEW may only append.
CREATE OR REPLACE VIEW project_team_members_v
WITH (security_invoker = true) AS
SELECT
  m.id, m.project_id, m.person_name, m.role_title, m.allocation_pct,
  m.start_date, m.end_date,
  c.monthly_cost,
  c.currency AS compensation_currency,
  (c.team_member_id IS NOT NULL) AS compensation_visible,
  m.source_file, m.source_sheet, m.source_row, m.imported_at,
  m.staff_id,
  s.position        AS staff_position,
  s.employment_type AS staff_employment_type,
  s.joined_on       AS staff_joined_on,
  s.contract_end    AS staff_contract_end,
  COALESCE(sup.name, s.supervisor_name) AS staff_supervisor
FROM project_team_members m
LEFT JOIN project_team_compensation c ON c.team_member_id = m.id
LEFT JOIN staff s   ON s.id = m.staff_id
LEFT JOIN staff sup ON sup.id = s.supervisor_id;

-- "Data last updated" also reflects staff and operations entries.
CREATE OR REPLACE FUNCTION app.data_freshness()
RETURNS TABLE (last_successful_sync timestamptz, last_run_status import_status, last_run_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, app AS $$
  SELECT
    GREATEST(
      (SELECT max(finished_at) FROM import_runs WHERE status IN ('success','partial','unchanged')),
      (SELECT max(updated_at) FROM projects),
      (SELECT max(updated_at) FROM project_financials),
      (SELECT max(updated_at) FROM project_milestones),
      (SELECT max(updated_at) FROM project_risks),
      (SELECT max(updated_at) FROM project_team_members),
      (SELECT max(updated_at) FROM staff),
      (SELECT max(updated_at) FROM operations_financials)),
    (SELECT status      FROM import_runs WHERE triggered_by <> 'manual_upload' ORDER BY started_at DESC LIMIT 1),
    (SELECT started_at  FROM import_runs WHERE triggered_by <> 'manual_upload' ORDER BY started_at DESC LIMIT 1)
$$;
