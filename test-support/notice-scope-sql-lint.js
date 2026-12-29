'use strict';

// ============================================================================
// Static SQL lint for the notice-scope PostgreSQL integration test (Phase 4B.44 correction)
// ============================================================================
// TEST SUPPORT ONLY. Needs no database. It exists because a statement such as
//
//     ALTER TABLEnotices ADD COLUMN x INT         pg_rolesWHERE rolname = ...        idx_notices_county_idON notices(...)
//     ALTERTABLE notices ...                      ... ADDCOLUMN constituency_id ...  ... ward_id ISNULL
//     `... notices_scope_check${GOOD_CHECK}`      (a placeholder glued to the word before it)
//
// is a malformed (or, for ISNULL, non-standard) statement that a fault-injection test could misread as a successful fault.
//
// Method: a CLOSED VOCABULARY. Every word of every SQL statement must be a known SQL keyword/function or a known identifier
// of this test's schema. A word that is neither is reported, and if it is two known words run together the report says
// which ("ALTERTABLE = ALTER + TABLE"). Placeholders (${...}) must be separated from their neighbours by whitespace or
// punctuation; the single allowed composition is "${t}_suffix".
//
// It is deliberately NOT a full SQL parser: it cannot prove a statement valid, only that it contains no glued or unknown
// word. A new identifier therefore has to be added to IDENTIFIERS below, on purpose, in a reviewed change.
// ============================================================================

const KEYWORDS = new Set(`
ADD AFTER ALTER ALWAYS AND AS BEFORE BEGIN BIGINT BOOLEAN BY CASCADE CASE CHECK COALESCE COLUMN COMMIT CONSTRAINT COUNT CREATE
CURRENT_SETTING CURRENT_USER DEFAULT DEFERRABLE DEFINER DELETE DISABLE DO DROP EACH ELSE ENABLE END EXECUTE EXISTS FALSE FOR FOREIGN
FROM FUNCTION HASH IF IN INDEX INSERT INT INTEGER INTO IS JOIN KEY LANGUAGE LENGTH LIKE NEW NOT NOW NULL OF OLD ON OR ORDER
PG_ADVISORY_XACT_LOCK PG_SLEEP PLPGSQL PRIMARY PROCEDURE REFERENCES REGCLASS RENAME REPLACE REPLICA RETURN RETURNS ROLLBACK ROW
SCHEMA SECURITY SELECT SERIAL SET STATEMENT TABLE TEXT THEN TIMESTAMP TO TO_REGCLASS TRIGGER TRUE TYPE UNIQUE UPDATE USING VALID
VALUES VARCHAR WHEN WHERE WITH
`.split(/\s+/).filter(Boolean));

const IDENTIFIERS = new Set(`
a body c candidates category choice column_name columns constituencies constituencies_gone constituency_id content counties county_id
created_at created_by data_type expires_at forum_posts id idx_notices_constituency_id idx_notices_county_id idx_notices_scope_level
indexrelid indisready indisvalid information_schema is_archived n name nit_scope_readiness_test_marker notices
notices_constituency_id_fk notices_county_id_fk notices_keep_scoped_ward_null notices_scope_check nspname oid other_t pg_class pg_index
pg_namespace pg_proc pg_roles pg_trigger phone priority proname public relkind relnamespace rolname rolsuper scope_level su table_name
tgisinternal tgname title updated_at users v votes ward_id ward_id_fk wards
`.split(/\s+/).filter(Boolean));

// Valid in PostgreSQL, but not standard SQL and exactly the form the review flagged: write IS NULL / IS NOT NULL.
const BANNED = new Map([['ISNULL', 'write IS NULL'], ['NOTNULL', 'write IS NOT NULL']]);

const PLACEHOLDER = '@PH@';
const known = (w) => KEYWORDS.has(w.toUpperCase()) || IDENTIFIERS.has(w);

// Two known words run together? ("ALTERTABLE" = ALTER + TABLE; "pg_rolesWHERE" = pg_roles + WHERE; "idx_notices_county_idON")
function splitGlued(word) {
  for (let i = 1; i < word.length; i++) {
    const a = word.slice(0, i);
    const b = word.slice(i);
    if (known(a) && (known(b) || splitGlued(b))) return [a, b];
  }
  return null;
}

// Findings for ONE evaluated SQL string (placeholders, if any, already written as ${...} or @PH@).
function lintSql(sql) {
  const findings = [];
  let text = String(sql).replace(/\$\{[^}]*\}/g, PLACEHOLDER);

  // placeholder spacing: never glued to a word before it; after it only whitespace, punctuation or "_suffix"
  const before = /([A-Za-z0-9_$)])@PH@/.exec(text);
  if (before) findings.push(`placeholder glued to the text before it ("${before[1]}\${...}"): add whitespace`);
  const after = /@PH@([A-Za-z0-9$])/.exec(text);
  if (after) findings.push(`placeholder glued to the text after it ("\${...}${after[1]}"): add whitespace`);

  text = text
    .replace(/--[^\n]*/g, ' ')                  // line comments
    .replace(/'(?:[^']|'')*'/g, ' ')            // string literals
    .replace(/\$[A-Za-z_]*\$/g, ' ')            // dollar-quote tags (the body between them is still linted)
    .replace(/@PH@_([A-Za-z0-9_]+)/g, ' @PH@ $1 '); // "${t}_ward_id_fk" -> placeholder + suffix word

  const words = text.split(/[^A-Za-z0-9_@$]+/).filter(Boolean);
  const reported = new Set();
  for (const w of words) {
    if (w === PLACEHOLDER || /^\d+$/.test(w) || /^\$\d+$/.test(w)) continue;
    if (BANNED.has(w.toUpperCase())) { if (!reported.has(w)) findings.push(`"${w}": ${BANNED.get(w.toUpperCase())}`); reported.add(w); continue; }
    if (known(w)) continue;
    if (reported.has(w)) continue;
    reported.add(w);
    const glued = splitGlued(w);
    findings.push(glued ? `"${w}" is two words run together: ${glued[0]} + ${glued[1]}` : `"${w}" is not a known SQL word or identifier of this test (typo, or add it to IDENTIFIERS on purpose)`);
  }
  return findings;
}

// ── extracting the SQL statements from a JavaScript source file ─────────────────────────────────────────────────
// A small scanner: string and template literals outside comments. Template placeholders become ${...}.
function scanLiterals(source) {
  const lits = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const nx = source[i + 1];
    if (ch === '/' && nx === '/') { while (i < n && source[i] !== '\n') i++; continue; }
    if (ch === '/' && nx === '*') { const e = source.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const line = source.slice(0, i).split('\n').length;
      let j = i + 1;
      let s = '';
      while (j < n && source[j] !== quote) {
        if (source[j] === '\\') { s += source[j] + (source[j + 1] || ''); j += 2; continue; }
        if (quote === '`' && source[j] === '$' && source[j + 1] === '{') {
          let depth = 1;
          let k = j + 2;
          while (k < n && depth) { if (source[k] === '{') depth++; else if (source[k] === '}') depth--; k++; }
          s += '${...}';
          j = k;
          continue;
        }
        s += source[j++];
      }
      if (j >= n) return { literals: lits, complete: false };
      lits.push({ quote, text: s, line });
      i = j + 1;
      continue;
    }
    i++;
  }
  return { literals: lits, complete: true };
}

// A literal is SQL when it STARTS with a statement verb (a test title or an error message does not).
const STATEMENT_START = /^\s*(?:\$\{\.\.\.\}\s+)?(?:SELECT|INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|BEGIN|ROLLBACK|COMMIT|WITH)\b/;

function lintSource(source) {
  const { literals, complete } = scanLiterals(source);
  const sql = literals.filter((l) => STATEMENT_START.test(l.text));
  const findings = [];
  for (const l of sql) for (const f of lintSql(l.text)) findings.push({ line: l.line, finding: f, sql: l.text.replace(/\s+/g, ' ').slice(0, 100) });
  return { findings, statements: sql.length, complete };
}

module.exports = { KEYWORDS, IDENTIFIERS, lintSql, lintSource, scanLiterals, splitGlued };
