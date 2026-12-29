'use strict';

// ============================================================================
// Fault-injection runner for the real-PostgreSQL notice-scope readiness test (Phase 4B.44 correction)
// ============================================================================
// TEST SUPPORT ONLY. Runs one case of test-support/notice-scope-fault-cases.js and says exactly what happened:
//
//   FAULT_SQL_FAILED  the fault statement itself raised an error (a syntax error, an unknown object, ...). That is a defect
//                     in the test, NEVER a successful injection, whatever state was expected, and it is reported with the
//                     SQLSTATE so a malformed statement is recognisable at once (42601 syntax_error, 42P01, 42703, ...).
//   NO_EFFECT         the statement ran but did not change the catalog of the notice-scope objects (a no-op "fault").
//                     Every case except the control must change it; the control must not.
//   INSPECT_FAILED    the inspector or the fingerprint query threw after the fault.
//   MISCLASSIFIED     the fault was applied and the inspector returned a state other than the expected one.
//   OK                applied, changed the catalog (or was the control), classified as expected.
//
// Expected classifications are never adjusted here; the runner only compares.
// ============================================================================

const { CONTROL_SQL } = require('./notice-scope-fault-cases');

const FAULT_STATUS = Object.freeze({
  OK: 'OK',
  FAULT_SQL_FAILED: 'FAULT_SQL_FAILED',
  NO_EFFECT: 'NO_EFFECT',
  INSPECT_FAILED: 'INSPECT_FAILED',
  MISCLASSIFIED: 'MISCLASSIFIED',
});

// One digest over every catalog row that describes the notice-scope objects: the columns (and their defaults), constraints,
// triggers and indexes of notices and the trigger function. Whole catalog rows (to_jsonb) so that ANY change shows (an enabled flag, a validity flag,
// a type modifier, a re-created object's OID), plus the pretty-printed definitions.
const FINGERPRINT_SQL = `/* fault:fingerprint */
  SELECT md5(COALESCE(string_agg(x, E'\\n' ORDER BY x), '')) AS fp, count(*)::int AS n FROM (
    SELECT 'att:' || to_jsonb(a)::text AS x FROM pg_attribute a WHERE a.attrelid = to_regclass('public.notices') AND a.attnum > 0
    UNION ALL
    SELECT 'def:' || to_jsonb(d)::text || pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d WHERE d.adrelid = to_regclass('public.notices')
    UNION ALL
    SELECT 'con:' || to_jsonb(k)::text || pg_get_constraintdef(k.oid) FROM pg_constraint k WHERE k.conrelid = to_regclass('public.notices')
    UNION ALL
    SELECT 'trg:' || to_jsonb(t)::text || pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE t.tgrelid = to_regclass('public.notices') AND NOT t.tgisinternal
    UNION ALL
    SELECT 'idx:' || c.relname::text || to_jsonb(i)::text || pg_get_indexdef(i.indexrelid) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = to_regclass('public.notices')
    UNION ALL
    SELECT 'fn:' || to_jsonb(p)::text FROM pg_proc p WHERE p.proname = 'notices_keep_scoped_ward_null' AND p.pronamespace = 'public'::regnamespace
  ) s`;

const fingerprint = async (client) => (await client.query(FINGERPRINT_SQL)).rows[0].fp;

const sqlstate = (e) => (e && e.code ? String(e.code) : 'no-sqlstate');
const brief = (e) => String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 160);

// fault: [label, sql, expected state, needsSuper]; inspectState(client) -> state string.
async function runFaultCase(pool, fault, { inspectState }) {
  const [label, sql, want] = fault;
  const isControl = sql === CONTROL_SQL;
  const client = await pool.connect();
  let destroy = false;
  let inTx = false;
  const result = (status, detail) => ({ label, status, want, detail });
  try {
    await client.query('BEGIN');
    inTx = true;

    let before;
    try { before = await fingerprint(client); } catch (e) { return result(FAULT_STATUS.INSPECT_FAILED, `fingerprint before the fault: ${sqlstate(e)} ${brief(e)}`); }

    try {
      await client.query(sql); // may hold several statements; any error aborts the case
    } catch (e) {
      const kind = /^42/.test(sqlstate(e)) ? 'malformed or stale SQL' : 'the database refused the fault';
      return result(FAULT_STATUS.FAULT_SQL_FAILED, `${kind} [SQLSTATE ${sqlstate(e)}]: ${brief(e)}`);
    }

    let after;
    try { after = await fingerprint(client); } catch (e) { return result(FAULT_STATUS.INSPECT_FAILED, `fingerprint after the fault: ${sqlstate(e)} ${brief(e)}`); }
    if (isControl && after !== before) return result(FAULT_STATUS.NO_EFFECT, 'the control changed the catalog');
    if (!isControl && after === before) return result(FAULT_STATUS.NO_EFFECT, 'the statement ran but the catalog did not change, so no fault was injected');

    let got;
    try { got = await inspectState(client); } catch (e) { return result(FAULT_STATUS.INSPECT_FAILED, `inspector: ${sqlstate(e)} ${brief(e)}`); }
    if (got !== want) return result(FAULT_STATUS.MISCLASSIFIED, `got ${got}, want ${want}`);
    return result(FAULT_STATUS.OK, '');
  } finally {
    if (inTx) {
      try { await client.query('ROLLBACK'); } catch (_) { destroy = true; }
    }
    client.release(destroy || undefined);
  }
}

const describeOutcome = (o) => `${o.label}: ${o.status}${o.detail ? ` - ${o.detail}` : ''}`;

module.exports = { FAULT_STATUS, FINGERPRINT_SQL, fingerprint, runFaultCase, describeOutcome };
