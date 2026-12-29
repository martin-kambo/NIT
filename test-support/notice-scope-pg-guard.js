'use strict';

// ============================================================================
// Disposable-database guard for __tests__/notice-scope-readiness.pg.test.js (Phase 4B.44 correction)
// ============================================================================
// TEST SUPPORT ONLY. Nothing in the application requires this file.
//
// The integration test drops and recreates the `public` schema of the database it is pointed at. This module decides,
// BEFORE anything is changed, whether that database may be destroyed, and performs every schema replacement itself
// so that no destructive statement can run without the checks having passed immediately before it.
//
// A run is allowed only when ALL of the following hold (each is checked; the first failures are reported together):
//
//   1. Opt-in           NOTICE_SCOPE_TEST_DATABASE_URL is set AND NOTICE_SCOPE_TEST_CONFIRM_DESTROY equals
//                       "destroy-all-data-in:<database name>" for THAT database (a stale variable cannot authorise another one).
//   2. Name             the database is named ^nit_test_[a-z0-9_]+$ (checked on the URL, and again as the server reports it).
//   3. Server version   the connected server is EXACTLY PostgreSQL 18.6, the agreed integration target: server_version_num is
//                       180006 and the server_version text says 18.6. Both are read from the server that answers the connection,
//                       never from the URL or from configuration. 16, 17, 18.x other than 18.6, 19 and a missing or malformed
//                       version are all refused. It is the FIRST thing read after connecting, by a VERSION-ONLY query (the two
//                       settings server_version and server_version_num and nothing else: no pg_roles, no pg_database, no other
//                       catalog). The database's identity (name, OID, the role's privileges) and every other catalog are read
//                       only AFTER that query has been accepted; a refused version ends the run with that one query.
//   4. Local only       the host is loopback ("localhost", 127.x.x.x, ::1) or a unix-socket directory. The URL must name its
//                       host explicitly (a missing host would silently fall back to the PGHOST environment variable) and may
//                       carry no connection parameter that could redirect it (hostaddr, service, options, dbname, ...).
//                       Render and every other hosted provider are refused by name first, for a clear message, and again by
//                       the loopback rule. Running inside a Render service is refused too.
//   5. Nothing else     the database has no other user schema, no event trigger and no publication.
//   6. Ownership        EITHER the public schema is completely empty (first run: no relation, function, type, operator,
//                       collation, extension, ... of any kind), OR it is the schema a previous run of THIS test created:
//                         - an ownership marker table with exactly the expected columns and exactly one row,
//                         - whose row is bound to this database's OID, to the OID of THIS incarnation of the public schema
//                           (a schema re-created by DROP/CREATE gets a new OID; the one initdb made is always 2200, which is
//                           never accepted), and to the marker table's own OID, sealed with a SHA-256 over those values,
//                         - AND every object in the schema is one this test (or the code it exercises) can create.
//                       A marker is therefore not trusted by its name: a table of that name that does not carry the
//                       matching OIDs and seal is refused, and so is a genuine marker that has an unexpected object
//                       beside it.
//
// Anything else -> GuardRefusal, nothing is changed, and the remedy is to use a freshly created empty database.
//
// Every DROP SCHEMA this test performs runs in the SAME transaction as a fresh re-check, on the same connection, of the
// server-side conditions (2 name, 3 version, 5 nothing else, 6 ownership), in the same order as at arming: BEGIN, the version-only
// query, and only if that is accepted the identity query and the catalogs, the ownership re-validation, and only then DROP SCHEMA.
// A server that changed version, or a schema that was swapped or polluted after the run started, is never dropped.
// (1 and 4 concern the URL and the environment, which cannot change.) At the end the test leaves the schema EMPTY (no marker), so
// the next run takes the "empty" path; the marker only matters to recover from a run that was killed half-way.
//
// LIMITS (stated so that nobody over-trusts it): this protects against accidents, not against someone who deliberately
// reproduces the marker, the OIDs and the seal by reading this file. It cannot prove a server is "disposable" beyond what
// the database itself reveals; the operator's explicit confirmation variable is the final authority.
// ============================================================================

const crypto = require('crypto');

const SUITE = 'nit-notice-scope-readiness-pg';
const MARKER_VERSION = 1;
const MARKER_TABLE = 'nit_scope_readiness_test_marker';
const URL_ENV = 'NOTICE_SCOPE_TEST_DATABASE_URL';
const CONFIRM_ENV = 'NOTICE_SCOPE_TEST_CONFIRM_DESTROY';
const CONFIRM_PREFIX = 'destroy-all-data-in:';
const DB_NAME_RE = /^nit_test_[a-z0-9_]+$/;
// The agreed integration target: EXACTLY PostgreSQL 18.6 (what production runs). server_version_num = major * 10000 + minor, so
// 18.6 is 180006. A different 18.x is refused on purpose; widening this is a one-constant change that needs its own review.
const REQUIRED_SERVER_VERSION = '18.6';
const REQUIRED_SERVER_VERSION_NUM = 180006;
const BOOTSTRAP_PUBLIC_SCHEMA_OID = '2200'; // the public schema initdb creates; never a schema this test created

const EXPECTED_MARKER_COLUMNS = [
  'marker_version:integer:true', 'suite:text:true', 'db_oid:oid:true', 'schema_oid:oid:true',
  'marker_table_oid:oid:true', 'nonce:text:true', 'seal:text:true',
].join(',');

const MARKER_DDL = `CREATE TABLE public.${MARKER_TABLE} (
  marker_version INT NOT NULL,
  suite TEXT NOT NULL,
  db_oid OID NOT NULL,
  schema_oid OID NOT NULL,
  marker_table_oid OID NOT NULL,
  nonce TEXT NOT NULL,
  seal TEXT NOT NULL
)`;

const REMEDY = 'Nothing was changed. Create a fresh, EMPTY, local PostgreSQL 18.6 database named nit_test_<something> (never production or '
  + `staging), then set ${URL_ENV} to it and ${CONFIRM_ENV}=${CONFIRM_PREFIX}<that database name>.`;

class GuardRefusal extends Error {
  constructor(reasons, remedy) {
    super(`REFUSING to run the destructive PostgreSQL integration test:\n  - ${reasons.join('\n  - ')}\n${remedy || REMEDY}`);
    this.name = 'GuardRefusal';
    this.code = 'NOTICE_SCOPE_TEST_GUARD_REFUSED';
    this.reasons = reasons;
  }
}

// ── 1-3. the connection URL and the environment (pure; no network) ───────────────────────────────────────────────
const HOSTED_RE = /(^|[.\-_])(render\.com|onrender\.com|amazonaws\.com|rds\.|azure|windows\.net|googleusercontent|googleapis|cloudsql|neon\.tech|supabase|aiven|heroku|digitalocean|railway|fly\.(dev|io)|elephantsql|cockroach|timescale|crunchybridge|tembo|xata|nile\.dev)/i;
const ALLOWED_PARAMS = new Set(['sslmode', 'connect_timeout', 'application_name', 'host']);

function isLoopbackHost(h) {
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && [m[1], m[2], m[3]].every((o) => Number(o) <= 255);
}

// Returns { db, host, hostKind, port } or throws GuardRefusal. Never echoes the user, the password or the whole URL.
function parseTarget(urlText, env = process.env) {
  const reasons = [];
  const refuse = () => { throw new GuardRefusal(reasons); };

  if (typeof urlText !== 'string' || !urlText.trim()) { reasons.push(`${URL_ENV} is not set`); refuse(); }
  let u;
  try { u = new URL(urlText); } catch (_) { reasons.push(`${URL_ENV} is not a valid connection URL`); refuse(); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) { reasons.push(`${URL_ENV} must be a postgres:// URL`); refuse(); }

  // database name
  let db = '';
  const rawPath = u.pathname.replace(/^\//, '');
  try { db = decodeURIComponent(rawPath); } catch (_) { db = ''; }
  if (!DB_NAME_RE.test(db)) reasons.push(`database "${db.slice(0, 60)}" is not named nit_test_ followed by lower-case letters, digits or underscores`);

  // parameters that could change where the connection really goes
  const seen = new Map();
  for (const [k, v] of u.searchParams) {
    if (seen.has(k)) reasons.push(`connection parameter "${k}" is repeated`);
    seen.set(k, v);
    if (!ALLOWED_PARAMS.has(k)) reasons.push(`connection parameter "${k}" is not allowed in a destructive test URL`);
  }

  // host
  const hostname = u.hostname.toLowerCase();
  const socketDir = seen.get('host');
  let host = '';
  let hostKind = 'tcp';
  if (socketDir !== undefined) {
    hostKind = 'socket';
    host = socketDir;
    if (!socketDir.startsWith('/')) reasons.push('the host= parameter must be an absolute unix-socket directory');
    if (hostname && !isLoopbackHost(hostname)) reasons.push(`host "${hostname}" is not a loopback address`);
  } else if (!hostname) {
    reasons.push('the URL does not name a host explicitly (a missing host would fall back to the PGHOST environment variable)');
  } else {
    host = hostname;
  }
  if (HOSTED_RE.test(hostname) || HOSTED_RE.test(socketDir || '')) {
    reasons.push('the host looks like a hosted database (Render or another provider): hosted databases are never accepted');
  } else if (hostKind === 'tcp' && hostname && !isLoopbackHost(hostname)) {
    reasons.push(`host "${hostname}" is not a loopback address (only localhost, 127.x.x.x, ::1 or a unix socket are accepted)`);
  }

  // where this process runs
  if (env && (env.RENDER === 'true' || env.RENDER_SERVICE_ID || env.RENDER_EXTERNAL_URL)) {
    reasons.push('this process is running inside a Render service');
  }

  // explicit, database-specific confirmation (last, so structural problems are reported first)
  const want = CONFIRM_PREFIX + db;
  if (!env || env[CONFIRM_ENV] !== want) {
    reasons.push(`${CONFIRM_ENV} is not set to exactly "${DB_NAME_RE.test(db) ? want : `${CONFIRM_PREFIX}<database name>`}"`);
  }

  if (reasons.length) refuse();
  return { db, host, hostKind, port: u.port || '5432' };
}

// ── SQL (read-only except the marker/schema statements further down). Tagged so tests can route them. ─────────────
const SQL = {
  // STAGE A, the version-only preflight: the first query of a connection and of every re-check. It reads the two version settings
  // and NOTHING else (no catalog, no function of the session such as current_database()).
  version: `/* guard:version */ SELECT current_setting('server_version') AS version, current_setting('server_version_num') AS version_num`,
  // STAGE B, the server's identity: sent only after STAGE A has accepted the version.
  identity: `/* guard:identity */ SELECT current_database()::text AS db,
    COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS su,
    (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db_oid`,
  publicSchema: "/* guard:public-schema */ SELECT oid::text AS oid FROM pg_namespace WHERE nspname = 'public'",
  otherSchemas: "/* guard:other-schemas */ SELECT nspname::text AS name FROM pg_namespace WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%' ORDER BY nspname",
  eventTriggers: '/* guard:event-triggers */ SELECT evtname::text AS name FROM pg_event_trigger ORDER BY evtname',
  publications: '/* guard:publications */ SELECT pubname::text AS name FROM pg_publication ORDER BY pubname',
  // Every kind of object that can live in a schema. kind is 'relation:<relkind>', 'function', 'type:row' (a table's row type),
  // 'type:rowarray' (its array type), 'type:standalone' (any other type) or the catalog name; parent is the table of an index
  // or the relation behind a row type.
  inventory: `/* guard:inventory */
    SELECT 'relation:' || c.relkind::text AS kind, c.relname::text AS name, COALESCE(tp.relname::text, '') AS parent
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      LEFT JOIN pg_index ix ON ix.indexrelid = c.oid
      LEFT JOIN pg_class tp ON tp.oid = ix.indrelid
    UNION ALL
    SELECT 'function', p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')', ''
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
    UNION ALL
    SELECT CASE WHEN t.typrelid <> 0 AND rc.relkind <> 'c' THEN 'type:row'
                WHEN t.typcategory = 'A' AND et.typrelid <> 0 AND erc.relkind <> 'c' THEN 'type:rowarray'
                ELSE 'type:standalone' END,
           t.typname::text, COALESCE(rc.relname, erc.relname, '')::text
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace AND n.nspname = 'public'
      LEFT JOIN pg_class rc ON rc.oid = t.typrelid
      LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
      LEFT JOIN pg_class erc ON erc.oid = et.typrelid
    UNION ALL SELECT 'operator', o.oprname::text, '' FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'collation', o.collname::text, '' FROM pg_collation o JOIN pg_namespace n ON n.oid = o.collnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'conversion', o.conname::text, '' FROM pg_conversion o JOIN pg_namespace n ON n.oid = o.connamespace AND n.nspname = 'public'
    UNION ALL SELECT 'opclass', o.opcname::text, '' FROM pg_opclass o JOIN pg_namespace n ON n.oid = o.opcnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'opfamily', o.opfname::text, '' FROM pg_opfamily o JOIN pg_namespace n ON n.oid = o.opfnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'ts-config', o.cfgname::text, '' FROM pg_ts_config o JOIN pg_namespace n ON n.oid = o.cfgnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'ts-dictionary', o.dictname::text, '' FROM pg_ts_dict o JOIN pg_namespace n ON n.oid = o.dictnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'ts-parser', o.prsname::text, '' FROM pg_ts_parser o JOIN pg_namespace n ON n.oid = o.prsnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'ts-template', o.tmplname::text, '' FROM pg_ts_template o JOIN pg_namespace n ON n.oid = o.tmplnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'statistics', o.stxname::text, '' FROM pg_statistic_ext o JOIN pg_namespace n ON n.oid = o.stxnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'extension', o.extname::text, '' FROM pg_extension o JOIN pg_namespace n ON n.oid = o.extnamespace AND n.nspname = 'public'
    UNION ALL SELECT 'default-acl', o.defaclobjtype::text, '' FROM pg_default_acl o JOIN pg_namespace n ON n.oid = o.defaclnamespace AND n.nspname = 'public'
    ORDER BY 1, 2, 3`,
  markerShape: `/* guard:marker-shape */ SELECT c.oid::text AS table_oid, c.relkind::text AS relkind,
      COALESCE((SELECT string_agg(a.attname::text || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text, ',' ORDER BY a.attnum)
                  FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '') AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = '${MARKER_TABLE}'`,
  markerRows: `/* guard:marker-rows */ SELECT marker_version, suite, db_oid::text AS db_oid, schema_oid::text AS schema_oid,
      marker_table_oid::text AS marker_table_oid, nonce, seal FROM public.${MARKER_TABLE}`,
  markerIdentity: `/* guard:marker-identity */ SELECT (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db_oid,
      (SELECT oid::text FROM pg_namespace WHERE nspname = 'public') AS schema_oid,
      'public.${MARKER_TABLE}'::regclass::oid::text AS marker_table_oid`,
  markerInsert: `/* guard:marker-insert */ INSERT INTO public.${MARKER_TABLE} (marker_version, suite, db_oid, schema_oid, marker_table_oid, nonce, seal)
      VALUES ($1::int, $2, $3::oid, $4::oid, $5::oid, $6, $7)`,
};

// ── what this test (and the code it exercises) is allowed to leave in the public schema ──────────────────────────
// Fixture tables of the test, `ad_requests` (created by ensureNoticesTable()) and `constituencies_gone` (a table the atomic
// installer test renames and renames back). Sequences are the SERIAL ones of the fixture tables. Indexes: <table>_pkey and the
// idx_<table>_* indexes the migrations create. The one function is the notice-scope trigger function.
const OWNED_TABLES = new Set([
  'counties', 'constituencies', 'constituencies_gone', 'wards', 'users', 'votes', 'forum_posts', 'candidates', 'notices',
  'ad_requests', MARKER_TABLE,
]);
const OWNED_SEQUENCES = new Set(['counties', 'constituencies', 'wards', 'users', 'votes', 'forum_posts', 'candidates', 'notices'].map((t) => `${t}_id_seq`));
const PKEY_RE = /^(counties|constituencies|wards|users|votes|forum_posts|candidates|notices|ad_requests)_pkey$/;
const INDEX_RE = /^idx_(users|votes|notices|forum_posts|candidates)_[a-z0-9_]+$/;
const OWNED_FUNCTION = 'notices_keep_scoped_ward_null()';

function isOwnedObject(o) {
  switch (o.kind) {
    case 'relation:r': return OWNED_TABLES.has(o.name);
    case 'relation:S': return OWNED_SEQUENCES.has(o.name);
    case 'relation:i': return OWNED_TABLES.has(o.parent) && (PKEY_RE.test(o.name) || INDEX_RE.test(o.name));
    case 'function': return o.name === OWNED_FUNCTION;
    case 'type:row': return (OWNED_TABLES.has(o.parent) || OWNED_SEQUENCES.has(o.parent)) && o.name === o.parent;
    case 'type:rowarray': return (OWNED_TABLES.has(o.parent) || OWNED_SEQUENCES.has(o.parent)) && o.name === `_${o.parent}`;
    default: return false; // views, materialised views, foreign tables, composite/enum/domain types, operators, collations, extensions, ...
  }
}

const unexpectedObjects = (inventory) => inventory.filter((o) => !isOwnedObject(o));
const label = (o) => `${o.kind} ${o.name}${o.parent ? ` [on ${o.parent}]` : ''}`;

function computeSeal({ dbOid, schemaOid, markerTableOid, nonce }) {
  return crypto.createHash('sha256').update([SUITE, MARKER_VERSION, dbOid, schemaOid, markerTableOid, nonce].join('|')).digest('hex');
}

// ── reading the database (read-only) ─────────────────────────────────────────────────────────────────────────────
// STAGE A: which server is answering? Only its version, read from the connected server itself, with a query that touches no catalog.
async function readVersion(query) {
  const res = await query(SQL.version);
  return res && Array.isArray(res.rows) ? res.rows[0] : undefined;
}

// STAGE B: which database is it, and as which kind of role? Never called before the version has been accepted.
async function readIdentity(query) {
  const res = await query(SQL.identity);
  return res && Array.isArray(res.rows) ? res.rows[0] : undefined;
}

// Stage A, then (only if the version is accepted) stage B, then the catalogs. `knownVersion` is the stage A row when the caller has
// just read it (arm()); it is judged again here, which sends nothing. When the version is refused the snapshot holds the version row
// and the reasons and NOTHING ELSE was queried: no identity, no catalog.
async function takeSnapshot(query, knownVersion) {
  const names = async (sql) => (await query(sql)).rows.map((r) => r.name);
  const versionRow = knownVersion || await readVersion(query);
  const versionReasons = checkServerVersion(versionRow);
  if (versionReasons.length) {
    return { versionRow, versionReasons, identity: undefined, server: undefined, schema: null, otherSchemas: [], eventTriggers: [], publications: [], inventory: [], marker: null };
  }
  const identity = await readIdentity(query);
  const server = identity && typeof identity === 'object' ? { ...identity, ...versionRow } : undefined; // db, su, db_oid, version, version_num (the version that was judged always wins)
  const schemaRow = (await query(SQL.publicSchema)).rows[0] || null;
  const snap = {
    versionRow,
    versionReasons,
    identity,
    server,
    schema: schemaRow ? { oid: String(schemaRow.oid) } : null,
    otherSchemas: await names(SQL.otherSchemas),
    eventTriggers: await names(SQL.eventTriggers),
    publications: await names(SQL.publications),
    inventory: [],
    marker: null,
  };
  if (!schemaRow) return snap;
  snap.inventory = (await query(SQL.inventory)).rows.map((r) => ({ kind: r.kind, name: r.name, parent: r.parent || '' }));
  const shape = (await query(SQL.markerShape)).rows[0] || null;
  if (shape) {
    snap.marker = { shape, rows: null };
    // The marker's rows are read only from an ordinary table with exactly the expected columns, never from a lookalike.
    if (shape.relkind === 'r' && shape.columns === EXPECTED_MARKER_COLUMNS) snap.marker.rows = (await query(SQL.markerRows)).rows;
  }
  return snap;
}

// ── deciding (pure) ──────────────────────────────────────────────────────────────────────────────────────────────
function markerReasons(snap) {
  const m = snap.marker;
  if (!m) return [`the ownership marker table ${MARKER_TABLE} is missing, so the objects in the public schema cannot be shown to belong to this test`];
  if (m.shape.relkind !== 'r') return [`${MARKER_TABLE} is not an ordinary table`];
  if (m.shape.columns !== EXPECTED_MARKER_COLUMNS) return [`${MARKER_TABLE} does not have the columns this test gives it (a table of that name made by someone else)`];
  if (!m.rows || m.rows.length !== 1) return [`${MARKER_TABLE} must hold exactly one row, found ${m.rows ? m.rows.length : 'none readable'}`];
  const r = m.rows[0];
  const out = [];
  if (r.suite !== SUITE) out.push('the marker row belongs to a different suite');
  if (Number(r.marker_version) !== MARKER_VERSION) out.push('the marker row has an unknown version');
  if (String(r.db_oid) !== String(snap.server.db_oid)) out.push('the marker was created in a different database');
  if (String(r.schema_oid) !== String(snap.schema.oid)) out.push('the public schema is not the one this test created (it was replaced since the marker was written)');
  if (String(snap.schema.oid) === BOOTSTRAP_PUBLIC_SCHEMA_OID) out.push('the public schema is the one initdb created, never one this test created');
  if (String(r.marker_table_oid) !== String(m.shape.table_oid)) out.push('the marker row does not describe this marker table (copied from elsewhere)');
  const seal = computeSeal({ dbOid: r.db_oid, schemaOid: r.schema_oid, markerTableOid: r.marker_table_oid, nonce: r.nonce });
  if (r.seal !== seal) out.push('the marker seal does not verify');
  return out;
}

// What the server itself reported, shortened and quoted, for a refusal message.
const shown = (v) => (v === undefined || v === null ? 'nothing' : JSON.stringify(String(v).slice(0, 60)));

// The version rule (pure). `server` is the row of SQL.version: { version: 'server_version', version_num: 'server_version_num' }.
// The only accepted server is exactly REQUIRED_SERVER_VERSION: server_version_num === 180006 AND a server_version text that says
// 18.6 and agrees with it. A missing or malformed value, or two values that disagree, is a refusal, never a guess.
function checkServerVersion(server) {
  const requirement = `this destructive test runs only on PostgreSQL ${REQUIRED_SERVER_VERSION} (server_version_num ${REQUIRED_SERVER_VERSION_NUM})`;
  if (!server || typeof server !== 'object') return [`the server did not report its version, and ${requirement}`];
  const raw = server.version_num;
  const num = typeof raw === 'string' ? raw : (typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : '');
  if (!/^[1-9]\d{5}$/.test(num)) return [`the server did not report a valid server_version_num (got ${shown(raw)}), and ${requirement}`];
  const n = Number(num);
  const found = `${Math.floor(n / 10000)}.${n % 10000}`;
  const reasons = [];
  if (n !== REQUIRED_SERVER_VERSION_NUM) reasons.push(`the connected server is PostgreSQL ${found} (server_version_num ${num}), and ${requirement}`);
  const text = typeof server.version === 'string' ? /^(\d+)\.(\d+)(?:\s|$)/.exec(server.version) : null;
  if (!text) reasons.push(`the server did not report a usable server_version (got ${shown(server.version)}), and ${requirement}`);
  else if (`${text[1]}.${text[2]}` !== found) reasons.push(`server_version (${shown(server.version)}) and server_version_num (${num}) disagree, so the version cannot be trusted`);
  return reasons;
}

// The identity rule (pure), judged only after the version was accepted. `identity` is the row of SQL.identity.
function identityReasons(identity, target) {
  if (!identity || typeof identity !== 'object') return ['the server did not report which database it is (current_database()), so it cannot be shown to be the one the URL names'];
  const reasons = [];
  if (identity.db !== target.db) reasons.push(`the server reports database "${identity.db}", not the "${target.db}" the URL names`);
  if (!DB_NAME_RE.test(String(identity.db))) reasons.push(`the server reports database "${identity.db}", which is not named nit_test_*`);
  return reasons;
}

// -> { mode: 'fresh' | 'owned' | null, reasons: [...] }; reasons empty means the database may be used.
// A refused version is the only reason reported (nothing else was read). Then the identity, then the catalogs.
function evaluate(snap, target) {
  if (snap.versionReasons.length) return { mode: null, reasons: [...snap.versionReasons] };
  const reasons = identityReasons(snap.identity, target);
  if (!snap.server) return { mode: null, reasons };
  if (!snap.schema) reasons.push('the database has no public schema');
  if (snap.otherSchemas.length) reasons.push(`the database has other schemas (${snap.otherSchemas.slice(0, 8).join(', ')}): this is not a throw-away database`);
  if (snap.eventTriggers.length) reasons.push(`the database has event triggers (${snap.eventTriggers.slice(0, 5).join(', ')})`);
  if (snap.publications.length) reasons.push(`the database has publications (${snap.publications.slice(0, 5).join(', ')})`);
  let mode = null;
  if (snap.schema) {
    if (snap.inventory.length === 0) {
      mode = 'fresh';
    } else {
      mode = 'owned';
      reasons.push(...markerReasons(snap));
      const bad = unexpectedObjects(snap.inventory);
      if (bad.length) {
        reasons.push(`the public schema contains ${bad.length} object(s) this test does not create: ${bad.slice(0, 12).map(label).join('; ')}${bad.length > 12 ? `; and ${bad.length - 12} more` : ''}`);
      }
    }
  }
  return { mode, reasons };
}

// ── arming ───────────────────────────────────────────────────────────────────────────────────────────────────────
const ARMED = new WeakSet(); // only objects arm() made are accepted by the destructive functions

// Read-only. Returns the armed state, or throws GuardRefusal.
async function arm(query, target) {
  // STAGE A, the version-only preflight: ONE read-only query that reads the two version settings and nothing else. The version comes
  // from the connected server, never from the URL. A server that is not exactly PostgreSQL 18.6 is refused HERE: no identity query,
  // no pg_roles / pg_database / other catalog is ever sent, and no armed state exists.
  const versionRow = await readVersion(query);
  const versionReasons = checkServerVersion(versionRow);
  if (versionReasons.length) throw new GuardRefusal(versionReasons);
  // STAGE B (identity: database, OID, role privileges) and the catalogs, reached only with an accepted version.
  const snap = await takeSnapshot(query, versionRow);
  const { mode, reasons } = evaluate(snap, target);
  if (reasons.length) throw new GuardRefusal(reasons);
  const armed = {
    target,
    mode,
    version: String(snap.server.version),
    versionNum: Number(snap.server.version_num),
    isSuper: !!snap.server.su,
    dbOid: String(snap.server.db_oid),
    schemaOid: snap.schema.oid, // the incarnation of the public schema this run expects to find next
    expectMarker: mode === 'owned',
  };
  ARMED.add(armed);
  return armed;
}

function assertArmed(armed) {
  if (!armed || !ARMED.has(armed)) throw new GuardRefusal(['the safety checks have not passed (no armed state)']);
}

// Re-run immediately before a destructive statement, on the connection that will run it.
async function recheck(query, armed) {
  assertArmed(armed);
  const snap = await takeSnapshot(query);
  const { mode, reasons } = evaluate(snap, armed.target);
  if (!reasons.length) {
    if (snap.schema.oid !== armed.schemaOid) reasons.push('the public schema was replaced by someone else since this run started');
    if (armed.expectMarker && mode !== 'owned') reasons.push('the schema this run created has been emptied by someone else');
    if (!armed.expectMarker && mode === 'owned') reasons.push('objects appeared in the public schema, which was empty when this run started');
  }
  if (reasons.length) throw new GuardRefusal(reasons);
  return snap;
}

// DROP + CREATE the public schema (+ marker + fixture) in ONE transaction that begins with a fresh ownership re-check.
async function replaceSchema(pool, armed, { marker, fixtureSql }) {
  assertArmed(armed);
  const client = await pool.connect();
  let destroy = false;
  let inTx = false;
  try {
    const q = (sql, params) => client.query(sql, params);
    await q('BEGIN');
    inTx = true;
    await recheck(q, armed);
    await q('DROP SCHEMA public CASCADE');
    await q('CREATE SCHEMA public');
    const schemaOid = String((await q(SQL.publicSchema)).rows[0].oid);
    if (marker) {
      await q(MARKER_DDL);
      const id = (await q(SQL.markerIdentity)).rows[0];
      const nonce = crypto.randomBytes(16).toString('hex');
      const seal = computeSeal({ dbOid: id.db_oid, schemaOid: id.schema_oid, markerTableOid: id.marker_table_oid, nonce });
      await q(SQL.markerInsert, [MARKER_VERSION, SUITE, id.db_oid, id.schema_oid, id.marker_table_oid, nonce, seal]);
    }
    if (fixtureSql) await q(fixtureSql);
    await q('COMMIT');
    inTx = false;
    armed.schemaOid = schemaOid;
    armed.expectMarker = !!marker;
  } catch (err) {
    if (inTx) {
      try { await client.query('ROLLBACK'); } catch (_) { destroy = true; }
    }
    throw err;
  } finally {
    client.release(destroy || undefined);
  }
}

// Start of every test: a fresh public schema holding the marker and the fixture.
const resetPublicSchema = (pool, armed, fixtureSql) => replaceSchema(pool, armed, { marker: true, fixtureSql });
// End of the run: an EMPTY public schema again (no marker), so the next run takes the "empty" path.
const cleanupPublicSchema = (pool, armed) => replaceSchema(pool, armed, { marker: false });

module.exports = {
  SUITE, MARKER_VERSION, MARKER_TABLE, MARKER_DDL, URL_ENV, CONFIRM_ENV, CONFIRM_PREFIX, DB_NAME_RE, BOOTSTRAP_PUBLIC_SCHEMA_OID,
  REQUIRED_SERVER_VERSION, REQUIRED_SERVER_VERSION_NUM, checkServerVersion, identityReasons,
  EXPECTED_MARKER_COLUMNS, OWNED_TABLES, OWNED_SEQUENCES, SQL, GuardRefusal,
  parseTarget, isLoopbackHost, isOwnedObject, unexpectedObjects, computeSeal,
  takeSnapshot, evaluate, arm, recheck, resetPublicSchema, cleanupPublicSchema,
};
