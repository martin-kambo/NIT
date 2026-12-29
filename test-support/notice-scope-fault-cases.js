'use strict';

// ============================================================================
// Fault cases for the real-PostgreSQL notice-scope readiness test (Phase 4B.44 correction)
// ============================================================================
// DATA ONLY. Moved, unchanged, out of __tests__/notice-scope-readiness.pg.test.js so that every statement can be
// linted WITHOUT a database (__tests__/notice-scope-pg-safety.test.js). Labels, SQL text and expected classifications
// are exactly the ones the integration test used before; none was changed to make a test pass.
//
// Each case is  [label, sql, expected state, needs superuser?]  and is run by test-support/notice-scope-fault-runner.js
// inside BEGIN ... ROLLBACK. The runner treats ANY error from `sql` (a syntax error above all) as a defect of the
// test, and requires every case except the control to change the catalog, so a fault that did not really happen can
// never count as a successful injection.
// ============================================================================

const GOOD_CHECK = `CHECK (COALESCE(
 (scope_level IS NULL AND county_id IS NULL AND constituency_id IS NULL)
 OR (scope_level = 'PLATFORM' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'COUNTY' AND county_id IS NOT NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'CONSTITUENCY' AND county_id IS NULL AND constituency_id IS NOT NULL AND ward_id IS NULL)
 OR (scope_level = 'WARD' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NOT NULL), false))`;
const swapCheck = (expr) => `ALTER TABLE notices DROP CONSTRAINT notices_scope_check; ALTER TABLE notices ADD CONSTRAINT notices_scope_check ${expr}`;
const dropTrg = 'DROP TRIGGER notices_keep_scoped_ward_null ON notices;';
const newTrg = (when, extra) => `${dropTrg} CREATE TRIGGER notices_keep_scoped_ward_null BEFORE ${extra || 'UPDATE OF ward_id'} ON notices FOR EACH ROW ${when} EXECUTE PROCEDURE notices_keep_scoped_ward_null()`;
const GOOD_WHEN = 'WHEN (OLD.ward_id IS NULL AND NEW.ward_id IS NOT NULL)';
const replaceFn = (body) => `CREATE OR REPLACE FUNCTION notices_keep_scoped_ward_null() RETURNS trigger AS $f$ ${body} $f$ LANGUAGE plpgsql`;

// [label, sql, expected state, needs superuser]
const FAULTS = [
  ['control (no fault)', 'SELECT 1', 'INSTALLED'],
  ['column scope_level dropped (cascades the CHECK and its index)', 'ALTER TABLE notices DROP COLUMN scope_level CASCADE', 'PARTIAL'],
  ['column county_id dropped', 'ALTER TABLE notices DROP COLUMN county_id CASCADE', 'PARTIAL'],
  ['column constituency_id dropped', 'ALTER TABLE notices DROP COLUMN constituency_id CASCADE', 'PARTIAL'],
  ['county FK dropped', 'ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk', 'PARTIAL'],
  ['constituency FK dropped', 'ALTER TABLE notices DROP CONSTRAINT notices_constituency_id_fk', 'PARTIAL'],
  ['CHECK dropped', 'ALTER TABLE notices DROP CONSTRAINT notices_scope_check', 'PARTIAL'],
  ['trigger dropped', dropTrg.replace(';', ''), 'PARTIAL'],
  ['function dropped (cascades the trigger)', 'DROP FUNCTION notices_keep_scoped_ward_null() CASCADE', 'PARTIAL'],
  ['index scope_level dropped', 'DROP INDEX idx_notices_scope_level', 'PARTIAL'],
  ['index county_id dropped', 'DROP INDEX idx_notices_county_id', 'PARTIAL'],
  ['index constituency_id dropped', 'DROP INDEX idx_notices_constituency_id', 'PARTIAL'],
  ['columns only', 'DROP INDEX idx_notices_scope_level; DROP INDEX idx_notices_county_id; DROP INDEX idx_notices_constituency_id; DROP FUNCTION notices_keep_scoped_ward_null() CASCADE; ALTER TABLE notices DROP CONSTRAINT notices_scope_check; ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk; ALTER TABLE notices DROP CONSTRAINT notices_constituency_id_fk', 'PARTIAL'],
  ['every scope object dropped', 'ALTER TABLE notices DROP COLUMN scope_level CASCADE; ALTER TABLE notices DROP COLUMN county_id CASCADE; ALTER TABLE notices DROP COLUMN constituency_id CASCADE; DROP FUNCTION notices_keep_scoped_ward_null() CASCADE', 'NOT_INSTALLED'],
  ['trigger DISABLED', 'ALTER TABLE notices DISABLE TRIGGER notices_keep_scoped_ward_null', 'INVALID'],
  ['trigger ENABLE REPLICA', 'ALTER TABLE notices ENABLE REPLICA TRIGGER notices_keep_scoped_ward_null', 'INVALID'],
  ['trigger ENABLE ALWAYS (acceptable)', 'ALTER TABLE notices ENABLE ALWAYS TRIGGER notices_keep_scoped_ward_null', 'INSTALLED'],
  ['trigger AFTER', newTrg(GOOD_WHEN).replace('BEFORE', 'AFTER'), 'INVALID'],
  ['trigger FOR EACH STATEMENT', `${dropTrg} CREATE TRIGGER notices_keep_scoped_ward_null BEFORE UPDATE OF ward_id ON notices FOR EACH STATEMENT EXECUTE PROCEDURE notices_keep_scoped_ward_null()`, 'INVALID'],
  ['trigger INSERT OR UPDATE', `${dropTrg} CREATE TRIGGER notices_keep_scoped_ward_null BEFORE INSERT OR UPDATE OF ward_id ON notices FOR EACH ROW EXECUTE PROCEDURE notices_keep_scoped_ward_null()`, 'INVALID'],
  ['trigger on another column', newTrg(GOOD_WHEN, 'UPDATE OF title'), 'INVALID'],
  ['trigger WHEN (false)', newTrg('WHEN (false)'), 'INVALID'],
  ['trigger WHEN only for WARD notices', newTrg("WHEN (OLD.scope_level = 'WARD')"), 'INVALID'],
  ['trigger WHEN with a function call', newTrg('WHEN (pg_sleep(0) IS NULL OR true)'), 'INVALID'],
  ['trigger without WHEN (acceptable)', newTrg(''), 'INSTALLED'],
  ['trigger without OF column list (acceptable)', newTrg(GOOD_WHEN, 'UPDATE'), 'INSTALLED'],
  ['function body no-op', replaceFn('BEGIN RETURN NEW; END'), 'INVALID'],
  ['function protects only PLATFORM', replaceFn("BEGIN IF OLD.scope_level IN ('PLATFORM') THEN RETURN NULL; END IF; RETURN NEW; END"), 'INVALID'],
  ['function SECURITY DEFINER', 'ALTER FUNCTION notices_keep_scoped_ward_null() SECURITY DEFINER', 'INVALID'],
  ['function body re-indented (acceptable)', replaceFn("\n  BEGIN\n    IF OLD.scope_level IN ('PLATFORM',   'COUNTY', 'CONSTITUENCY') THEN\n      RETURN NULL;\n    END IF;\n    RETURN NEW;\n  END\n"), 'INSTALLED'],
  ['CHECK unwrapped (no COALESCE)', swapCheck(`CHECK (
 (scope_level IS NULL AND county_id IS NULL AND constituency_id IS NULL)
 OR (scope_level = 'PLATFORM' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'COUNTY' AND county_id IS NOT NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'CONSTITUENCY' AND county_id IS NULL AND constituency_id IS NOT NULL AND ward_id IS NULL)
 OR (scope_level = 'WARD' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NOT NULL))`), 'INVALID'],
  ['CHECK (true)', swapCheck('CHECK (true)'), 'INVALID'],
  ['CHECK without the WARD branch', swapCheck(`CHECK (COALESCE(
 (scope_level IS NULL AND county_id IS NULL AND constituency_id IS NULL)
 OR (scope_level = 'PLATFORM' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'COUNTY' AND county_id IS NOT NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'CONSTITUENCY' AND county_id IS NULL AND constituency_id IS NOT NULL AND ward_id IS NULL), false))`), 'INVALID'],
  ['CHECK lets PLATFORM carry a ward', swapCheck(`CHECK (COALESCE(
 (scope_level IS NULL AND county_id IS NULL AND constituency_id IS NULL)
 OR (scope_level = 'PLATFORM' AND county_id IS NULL AND constituency_id IS NULL)
 OR (scope_level = 'COUNTY' AND county_id IS NOT NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'CONSTITUENCY' AND county_id IS NULL AND constituency_id IS NOT NULL AND ward_id IS NULL)
 OR (scope_level = 'WARD' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NOT NULL), false))`), 'INVALID'],
  ['CHECK reads another column', swapCheck('CHECK (title IS NOT NULL OR scope_level IS NULL)'), 'INVALID'],
  ['CHECK calls a function', swapCheck("CHECK (length(coalesce(scope_level, 'x')) > 0)"), 'INVALID'],
  ['CHECK NOT VALID', `ALTER TABLE notices DROP CONSTRAINT notices_scope_check; ALTER TABLE notices ADD CONSTRAINT notices_scope_check ${GOOD_CHECK} NOT VALID`, 'INVALID'],
  ['CHECK, CASE form without the outer COALESCE (still has the NULL hole)', swapCheck(`CHECK (COALESCE(
 CASE WHEN scope_level IS NULL THEN county_id IS NULL AND constituency_id IS NULL ELSE false END, false)
 OR (scope_level = 'PLATFORM' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'COUNTY' AND county_id IS NOT NULL AND constituency_id IS NULL AND ward_id IS NULL)
 OR (scope_level = 'CONSTITUENCY' AND county_id IS NULL AND constituency_id IS NOT NULL AND ward_id IS NULL)
 OR (scope_level = 'WARD' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NOT NULL))`), 'INVALID'],
  ['CHECK reordered / CASE-based but equivalent (acceptable)', swapCheck(`CHECK (COALESCE(
 CASE scope_level WHEN 'WARD' THEN county_id IS NULL AND constituency_id IS NULL AND ward_id IS NOT NULL
   WHEN 'COUNTY' THEN county_id IS NOT NULL AND constituency_id IS NULL AND ward_id IS NULL
   WHEN 'CONSTITUENCY' THEN county_id IS NULL AND constituency_id IS NOT NULL AND ward_id IS NULL
   WHEN 'PLATFORM' THEN county_id IS NULL AND constituency_id IS NULL AND ward_id IS NULL
   ELSE false END
 OR (scope_level IS NULL AND county_id IS NULL AND constituency_id IS NULL), false))`), 'INSTALLED'],
  ['county FK NOT VALID', 'ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk; ALTER TABLE notices ADD CONSTRAINT notices_county_id_fk FOREIGN KEY (county_id) REFERENCES counties(id) NOT VALID', 'INVALID'],
  ['county FK references the wrong table', 'ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk; ALTER TABLE notices ADD CONSTRAINT notices_county_id_fk FOREIGN KEY (county_id) REFERENCES wards(id)', 'INVALID'],
  ['constituency FK on the wrong column', 'ALTER TABLE notices DROP CONSTRAINT notices_constituency_id_fk; ALTER TABLE notices ADD CONSTRAINT notices_constituency_id_fk FOREIGN KEY (county_id) REFERENCES constituencies(id)', 'INVALID'],
  ['county FK ON DELETE CASCADE', 'ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk; ALTER TABLE notices ADD CONSTRAINT notices_county_id_fk FOREIGN KEY (county_id) REFERENCES counties(id) ON DELETE CASCADE', 'INVALID'],
  ['county FK DEFERRABLE', 'ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk; ALTER TABLE notices ADD CONSTRAINT notices_county_id_fk FOREIGN KEY (county_id) REFERENCES counties(id) DEFERRABLE', 'INVALID'],
  ['county FK name taken by a CHECK', 'ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk; ALTER TABLE notices ADD CONSTRAINT notices_county_id_fk CHECK (true)', 'INVALID'],
  ['scope_level is TEXT', `ALTER TABLE notices DROP COLUMN scope_level CASCADE; ALTER TABLE notices ADD COLUMN scope_level TEXT; CREATE INDEX idx_notices_scope_level ON notices(scope_level); ALTER TABLE notices ADD CONSTRAINT notices_scope_check ${GOOD_CHECK}`, 'INVALID'],
  ['scope_level is VARCHAR(50)', 'ALTER TABLE notices ALTER COLUMN scope_level TYPE VARCHAR(50)', 'INVALID'],
  ['county_id is BIGINT', 'ALTER TABLE notices DROP CONSTRAINT notices_county_id_fk; ALTER TABLE notices ALTER COLUMN county_id TYPE BIGINT; ALTER TABLE notices ADD CONSTRAINT notices_county_id_fk FOREIGN KEY (county_id) REFERENCES counties(id)', 'INVALID'],
  ['scope_level NOT NULL', 'ALTER TABLE notices ALTER COLUMN scope_level SET NOT NULL', 'INVALID'],
  ["scope_level DEFAULT 'PLATFORM'", "ALTER TABLE notices ALTER COLUMN scope_level SET DEFAULT 'PLATFORM'", 'INVALID'],
  ['ward_id is BIGINT', `${dropTrg} ALTER TABLE notices DROP CONSTRAINT notices_scope_check; ALTER TABLE notices ALTER COLUMN ward_id TYPE BIGINT; ALTER TABLE notices ADD CONSTRAINT notices_scope_check ${GOOD_CHECK}; CREATE TRIGGER notices_keep_scoped_ward_null BEFORE UPDATE OF ward_id ON notices FOR EACH ROW ${GOOD_WHEN} EXECUTE PROCEDURE notices_keep_scoped_ward_null()`, 'INVALID'],
  ['index on the wrong column', 'DROP INDEX idx_notices_county_id; CREATE INDEX idx_notices_county_id ON notices(title)', 'INVALID'],
  ['index partial', 'DROP INDEX idx_notices_scope_level; CREATE INDEX idx_notices_scope_level ON notices(scope_level) WHERE scope_level IS NOT NULL', 'INVALID'],
  ['index UNIQUE', 'DROP INDEX idx_notices_scope_level; CREATE UNIQUE INDEX idx_notices_scope_level ON notices(scope_level)', 'INVALID'],
  ['index hash', 'DROP INDEX idx_notices_county_id; CREATE INDEX idx_notices_county_id ON notices USING hash (county_id)', 'INVALID'],
  ['index on an expression', 'DROP INDEX idx_notices_county_id; CREATE INDEX idx_notices_county_id ON notices((county_id + 0))', 'INVALID'],
  ['index with two columns', 'DROP INDEX idx_notices_county_id; CREATE INDEX idx_notices_county_id ON notices(county_id, title)', 'INVALID'],
  ['index on another table', 'DROP INDEX idx_notices_scope_level; CREATE TABLE other_t (scope_level VARCHAR(20)); CREATE INDEX idx_notices_scope_level ON other_t(scope_level)', 'INVALID'],
  ['index marked invalid (superuser)', "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_notices_scope_level'::regclass", 'INVALID', true],
  ['index not ready (superuser)', "UPDATE pg_index SET indisready = false WHERE indexrelid = 'idx_notices_scope_level'::regclass", 'INVALID', true],
];

// The one case that must change nothing; every other case must change the catalog.
const CONTROL_SQL = 'SELECT 1';

module.exports = { GOOD_CHECK, GOOD_WHEN, CONTROL_SQL, FAULTS };
