'use strict';

// ============================================================================
// Phase 4B.44 correction: the safeguards of the real-PostgreSQL integration test, tested WITHOUT any database
// ============================================================================
// Covers test-support/notice-scope-pg-guard.js (what may be destroyed), test-support/notice-scope-fault-runner.js (a SQL error
// or a no-op can never count as a successful fault injection) and test-support/notice-scope-sql-lint.js (no glued or unknown
// SQL word in the integration test or its fault cases). Runs in every `jest` run; it connects to nothing.
//
// The guard's decisions are exercised against an in-memory model of a PostgreSQL catalog (a fake server that answers the guard's
// tagged queries and applies its DDL transactionally). That proves the decision logic and the order of operations (no DROP SCHEMA
// before a passing re-check, ROLLBACK on any failure, ...). It does NOT prove the guard's SQL on a real server; that was checked
// separately, read-only, and is stated in the phase report.
// ============================================================================

const fs = require('fs');
const path = require('path');
const G = require('../test-support/notice-scope-pg-guard');
const { FAULTS, CONTROL_SQL } = require('../test-support/notice-scope-fault-cases');
const { FAULT_STATUS, runFaultCase, describeOutcome, FINGERPRINT_SQL } = require('../test-support/notice-scope-fault-runner');
const L = require('../test-support/notice-scope-sql-lint');

const attempt = async (fn) => { try { return { value: await fn() }; } catch (error) { return { error }; } };
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// ── an in-memory PostgreSQL catalog, just enough for the guard ──────────────────────────────────────────────────────
const FIXTURE_TABLES = ['counties', 'constituencies', 'wards', 'users', 'votes', 'forum_posts', 'candidates', 'notices'];
const FIXTURE_SQL = '/* fixture */ CREATE TABLE ...';
const FAILING_FIXTURE_SQL = '/* fixture-fails */ CREATE TABLE ...';

// serial: the table has a SERIAL id (a sequence) and a primary key (an index); the marker table has neither
function tableObjects(name, { serial = true, pkey = true } = {}) {
  const out = [
    { kind: 'relation:r', name, parent: '' },
    { kind: 'type:row', name, parent: name },
    { kind: 'type:rowarray', name: `_${name}`, parent: name },
  ];
  if (pkey) out.push({ kind: 'relation:i', name: `${name}_pkey`, parent: name });
  if (serial) out.push({ kind: 'relation:S', name: `${name}_id_seq`, parent: '' });
  return out;
}

function makeServer(initial = {}) {
  const st = {
    db: 'nit_test_x', dbOid: '16401', schemaOid: '2200', nextOid: 16500, version: '18.6', versionNum: '180006',
    otherSchemas: [], eventTriggers: [], publications: [], inventory: [], marker: null,
    ...initial,
  };
  const log = [];
  const sqls = []; // the full text of every statement, in order (log keeps the short tags)
  const released = [];
  let connects = 0;
  let saved = null;
  let failRollback = !!initial.failRollback;
  const server = {
    st, log, sqls, released,
    get connects() { return connects; },
    setFailRollback(v) { failRollback = v; },
    async query(sql, params) {
      const text = String(sql);
      const tag = (/guard:([a-z-]+)/.exec(text) || [])[1];
      log.push(tag ? `guard:${tag}` : text.trim().split(/\s+/).slice(0, 3).join(' '));
      sqls.push(text);
      // st.onlyVersionQueries: a server that fails loudly if anything but the version query (or BEGIN / ROLLBACK) is ever sent to it
      if (st.onlyVersionQueries && tag !== 'version' && text !== 'BEGIN' && text !== 'ROLLBACK') throw new Error(`QUERY SENT AFTER A REFUSED VERSION: ${text.trim().slice(0, 60)}`);
      switch (tag) {
        case 'version': { // STAGE A: only the two version settings
          if (st.noVersionRow) return { rows: [] };
          const row = {};
          if (st.version !== undefined) row.version = st.version; // a value left undefined is simulated as missing from the row
          if (st.versionNum !== undefined) row.version_num = st.versionNum;
          return { rows: [row] };
        }
        case 'identity': { // STAGE B: database, role privileges, database OID
          if (st.noIdentityRow) return { rows: [] };
          return { rows: [{ db: st.db, su: !!st.su, db_oid: st.dbOid, ...(st.identityExtra || {}) }] };
        }
        case 'public-schema': return { rows: st.schemaOid ? [{ oid: st.schemaOid }] : [] };
        case 'other-schemas': return { rows: st.otherSchemas.map((name) => ({ name })) };
        case 'event-triggers': return { rows: st.eventTriggers.map((name) => ({ name })) };
        case 'publications': return { rows: st.publications.map((name) => ({ name })) };
        case 'inventory': return { rows: st.schemaOid ? st.inventory.map((o) => ({ ...o })) : [] };
        case 'marker-shape': return { rows: st.marker ? [{ table_oid: st.marker.table_oid, relkind: st.marker.relkind, columns: st.marker.columns }] : [] };
        case 'marker-rows': return { rows: st.marker.rows.map((r) => ({ ...r })) };
        case 'marker-identity': return { rows: [{ db_oid: st.dbOid, schema_oid: st.schemaOid, marker_table_oid: st.marker.table_oid }] };
        case 'marker-insert': {
          const [marker_version, suite, db_oid, schema_oid, marker_table_oid, nonce, seal] = params;
          st.marker.rows.push({ marker_version, suite, db_oid, schema_oid, marker_table_oid, nonce, seal });
          return { rows: [] };
        }
        default: break;
      }
      if (text === 'BEGIN') { saved = JSON.stringify(st); return { rows: [] }; }
      if (text === 'COMMIT') { saved = null; return { rows: [] }; }
      if (text === 'ROLLBACK') {
        if (failRollback) throw new Error('connection lost');
        if (saved) { Object.assign(st, JSON.parse(saved)); saved = null; }
        return { rows: [] };
      }
      if (text === 'DROP SCHEMA public CASCADE') { st.schemaOid = null; st.inventory = []; st.marker = null; return { rows: [] }; }
      if (text === 'CREATE SCHEMA public') { st.schemaOid = String(st.nextOid++); return { rows: [] }; }
      if (text.startsWith(`CREATE TABLE public.${G.MARKER_TABLE}`)) {
        st.marker = { table_oid: String(st.nextOid++), relkind: 'r', columns: G.EXPECTED_MARKER_COLUMNS, rows: [] };
        st.inventory.push(...tableObjects(G.MARKER_TABLE, { serial: false, pkey: false }));
        return { rows: [] };
      }
      if (text === FIXTURE_SQL) { FIXTURE_TABLES.forEach((t) => st.inventory.push(...tableObjects(t))); return { rows: [] }; }
      if (text === FAILING_FIXTURE_SQL) { FIXTURE_TABLES.slice(0, 3).forEach((t) => st.inventory.push(...tableObjects(t))); throw new Error('fixture failed half-way'); }
      throw new Error(`the fake server does not know: ${text.slice(0, 80)}`);
    },
  };
  server.pool = {
    async connect() { connects += 1; return { query: (s, p) => server.query(s, p), release: (d) => { released.push(!!d); } }; },
  };
  return server;
}

const CONFIRM = { NOTICE_SCOPE_TEST_CONFIRM_DESTROY: 'destroy-all-data-in:nit_test_x' };
const TARGET = G.parseTarget('postgres://u:pw@localhost:5432/nit_test_x', CONFIRM);
const mutatesNothing = (log) => !log.some((l) => /^(DROP|CREATE|INSERT|ALTER|BEGIN|COMMIT)/.test(l));

// A database that a previous run of this test left behind (a run that was killed): produced by the guard's own reset.
async function leftoverServer(extra = {}) {
  const server = makeServer(extra);
  const armed = await G.arm((s, p) => server.query(s, p), TARGET);
  await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
  server.log.length = 0;
  return server;
}
const armOn = (server) => G.arm((s, p) => server.query(s, p), TARGET);
const refusal = async (promise) => { const r = await attempt(() => promise); return r.error; };

// ============================================================================
describe('1. connection URL and environment (no network is involved)', () => {
  const ok = (url, env = CONFIRM) => G.parseTarget(url, env);

  test.each([
    ['plain localhost', 'postgres://u:pw@localhost:5432/nit_test_x'],
    ['127.0.0.1', 'postgres://u:pw@127.0.0.1:5433/nit_test_x'],
    ['IPv6 loopback', 'postgres://u:pw@[::1]:5432/nit_test_x'],
    ['upper-case LOCALHOST', 'postgres://u:pw@LOCALHOST/nit_test_x'],
    ['unix socket directory', 'postgres://u:pw@localhost/nit_test_x?host=/var/run/postgresql'],
    ['postgresql:// scheme with sslmode', 'postgresql://u:pw@localhost/nit_test_x?sslmode=disable'],
  ])('accepted: %s', (_label, url) => {
    const t = ok(url);
    expect(t.db).toBe('nit_test_x');
  });

  test.each([
    ['postgres://u:pw@localhost:5432/postgres', 'is not named nit_test_'],
    ['postgres://u:pw@localhost:5432/nit_test_', 'is not named nit_test_'],
    ['postgres://u:pw@localhost:5432/NIT_TEST_x', 'is not named nit_test_'],
    ['postgres://u:pw@localhost:5432/nit_test_a-b', 'is not named nit_test_'],
    ['postgres://u:pw@localhost:5432/nit_test_x/extra', 'is not named nit_test_'],
    ['postgres://u:pw@localhost:5432/nit_prod', 'is not named nit_test_'],
    ['postgres://u:pw@dpg-abc.oregon-postgres.render.com/nit_test_x', 'hosted database'],
    ['postgres://u:pw@localhost.render.com/nit_test_x', 'hosted database'],
    ['postgres://u:pw@db1.abc.us-east-1.rds.amazonaws.com/nit_test_x', 'hosted database'],
    ['postgres://u:pw@ep-cool.neon.tech/nit_test_x', 'hosted database'],
    ['postgres://u:pw@db.abc.supabase.co/nit_test_x', 'hosted database'],
    ['postgres://u:pw@srv.postgres.database.azure.com/nit_test_x', 'hosted database'],
    ['postgres://u:pw@10.0.0.5/nit_test_x', 'not a loopback address'],
    ['postgres://u:pw@192.168.1.20/nit_test_x', 'not a loopback address'],
    ['postgres://u:pw@db.internal/nit_test_x', 'not a loopback address'],
    ['postgres://u:pw@128.0.0.1/nit_test_x', 'not a loopback address'],
    ['postgres:///nit_test_x', 'does not name a host explicitly'],
    ['postgres://u:pw@localhost/nit_test_x?hostaddr=10.0.0.5', '"hostaddr" is not allowed'],
    ['postgres://u:pw@localhost/nit_test_x?service=prod', '"service" is not allowed'],
    ['postgres://u:pw@localhost/nit_test_x?options=-csearch_path%3Dx', '"options" is not allowed'],
    ['postgres://u:pw@localhost/nit_test_x?dbname=production', '"dbname" is not allowed'],
    ['postgres://u:pw@localhost/nit_test_x?host=relative/dir', 'absolute unix-socket directory'],
    ['postgres://u:pw@10.1.1.1/nit_test_x?host=/var/run/postgresql', 'not a loopback address'],
    ['postgres://u:pw@localhost/nit_test_x?host=/a&host=/b', '"host" is repeated'],
    ['mysql://u:pw@localhost/nit_test_x', 'must be a postgres:// URL'],
    ['postgres://u:pw@/nit_test_x', 'not a valid connection URL'],
    ['this is not a url', 'not a valid connection URL'],
    ['', 'is not set'],
  ])('refused: %s', (url, fragment) => {
    const r = (() => { try { G.parseTarget(url, CONFIRM); return null; } catch (e) { return e; } })();
    expect(r instanceof G.GuardRefusal).toBe(true);
    expect(r.message).toContain(fragment);
    expect(r.message).toContain('Nothing was changed');
  });

  test('a missing, wrong, stale or differently-cased confirmation is refused; only the exact value for THIS database passes', () => {
    const url = 'postgres://u:pw@localhost:5432/nit_test_x';
    const bad = [undefined, '', 'yes', 'true', 'destroy-all-data-in:nit_test_y', 'destroy-all-data-in:nit_test_x ', 'DESTROY-ALL-DATA-IN:nit_test_x', 'destroy-all-data-in:'];
    bad.forEach((v) => {
      const env = v === undefined ? {} : { NOTICE_SCOPE_TEST_CONFIRM_DESTROY: v };
      const e = (() => { try { G.parseTarget(url, env); return null; } catch (x) { return x; } })();
      expect(e instanceof G.GuardRefusal).toBe(true);
      expect(e.message).toContain('NOTICE_SCOPE_TEST_CONFIRM_DESTROY is not set to exactly "destroy-all-data-in:nit_test_x"');
    });
    expect(G.parseTarget(url, CONFIRM).db).toBe('nit_test_x');
  });

  test('running inside a Render service is refused, whatever the URL says', () => {
    ['RENDER', 'RENDER_SERVICE_ID', 'RENDER_EXTERNAL_URL'].forEach((k) => {
      const env = { ...CONFIRM, [k]: k === 'RENDER' ? 'true' : 'srv-123' };
      const e = (() => { try { G.parseTarget('postgres://u:pw@localhost/nit_test_x', env); return null; } catch (x) { return x; } })();
      expect(e instanceof G.GuardRefusal).toBe(true);
      expect(e.message).toContain('running inside a Render service');
    });
  });

  test('a refusal never echoes the user name, the password or the host-less URL', () => {
    const urls = [
      'postgres://admin-user:Sup3rS3cret@dpg-abc.render.com/prod_db?sslmode=require',
      'postgres://admin-user:Sup3rS3cret@localhost/prod_db',
      'postgres://admin-user:Sup3rS3cret@10.0.0.9/nit_test_x',
    ];
    urls.forEach((url) => {
      const e = (() => { try { G.parseTarget(url, {}); return null; } catch (x) { return x; } })();
      expect(e instanceof G.GuardRefusal).toBe(true);
      expect(e.message.includes('Sup3rS3cret')).toBe(false);
      expect(e.message.includes('admin-user')).toBe(false);
    });
  });

  test('isLoopbackHost', () => {
    ['localhost', '127.0.0.1', '127.255.255.255', '::1', '[::1]'].forEach((h) => expect(G.isLoopbackHost(h)).toBe(true));
    ['', '10.0.0.1', '127.0.0', '127.0.0.256', 'localhost.example.com', '0.0.0.0', '::', 'example.com'].forEach((h) => expect(G.isLoopbackHost(h)).toBe(false));
  });
});

// ============================================================================
describe('2. what may be destroyed (empty schema, or a schema this test created and still fully owns)', () => {
  test('a completely empty public schema is accepted as a first run', async () => {
    const armed = await armOn(makeServer());
    expect(armed.mode).toBe('fresh');
    expect(armed.expectMarker).toBe(false);
    expect(armed.versionNum).toBe(180006);
  });

  test('arming itself is read-only: no DDL, DML or transaction is issued', async () => {
    const server = makeServer();
    await armOn(server);
    expect(mutatesNothing(server.log)).toBe(true);
  });

  test('a schema left by a killed run of THIS test (marker + fixture + trigger function + app tables) is accepted as owned', async () => {
    const server = await leftoverServer();
    server.st.inventory.push(
      { kind: 'function', name: 'notices_keep_scoped_ward_null()', parent: '' },
      ...tableObjects('ad_requests', { serial: false }), // UUID key: an index, no sequence
      { kind: 'relation:i', name: 'idx_notices_scope_level', parent: 'notices' },
      { kind: 'relation:i', name: 'idx_users_ward_id', parent: 'users' },
      { kind: 'relation:i', name: 'idx_forum_posts_category', parent: 'forum_posts' },
    );
    const armed = await armOn(server);
    expect(armed.mode).toBe('owned');
    expect(armed.expectMarker).toBe(true);
  });

  test('a renamed fixture table (the atomic installer test renames constituencies) is still owned', async () => {
    const server = await leftoverServer();
    server.st.inventory = server.st.inventory.filter((o) => o.name !== 'constituencies' && o.parent !== 'constituencies' && o.name !== '_constituencies');
    server.st.inventory.push(
      { kind: 'relation:r', name: 'constituencies_gone', parent: '' },
      { kind: 'relation:i', name: 'constituencies_pkey', parent: 'constituencies_gone' },
      { kind: 'type:row', name: 'constituencies_gone', parent: 'constituencies_gone' },
      { kind: 'type:rowarray', name: '_constituencies_gone', parent: 'constituencies_gone' },
    ); // its sequence constituencies_id_seq is still in the inventory
    expect((await armOn(server)).mode).toBe('owned');
  });

  // Every one of these is a database this guard must refuse, and it must refuse before changing anything.
  const mutations = [
    ['an unrelated table coexisting with a GENUINE marker (the marker alone proves nothing)', (st) => st.inventory.push(...tableObjects('customers')), 'does not create: relation:r customers'],
    ['an unrelated table with the name of a fixture table plus an unrelated index', (st) => st.inventory.push({ kind: 'relation:i', name: 'customers_email_key', parent: 'users' }), 'relation:i customers_email_key [on users]'],
    ['a view', (st) => st.inventory.push({ kind: 'relation:v', name: 'v_notices', parent: '' }), 'relation:v v_notices'],
    ['a materialised view', (st) => st.inventory.push({ kind: 'relation:m', name: 'mv', parent: '' }), 'relation:m mv'],
    ['a foreign table', (st) => st.inventory.push({ kind: 'relation:f', name: 'ft', parent: '' }), 'relation:f ft'],
    ['an unexpected sequence', (st) => st.inventory.push({ kind: 'relation:S', name: 'invoice_seq', parent: '' }), 'relation:S invoice_seq'],
    ['an unexpected function', (st) => st.inventory.push({ kind: 'function', name: 'audit_row()', parent: '' }), 'function audit_row()'],
    ['a function with the right name but arguments', (st) => st.inventory.push({ kind: 'function', name: 'notices_keep_scoped_ward_null(integer)', parent: '' }), 'function notices_keep_scoped_ward_null(integer)'],
    ['an enum or composite type', (st) => st.inventory.push({ kind: 'type:standalone', name: 'status', parent: '' }), 'type:standalone status'],
    ['a row type that does not belong to an owned table', (st) => st.inventory.push({ kind: 'type:row', name: 'customers', parent: 'customers' }), 'type:row customers'],
    ['an operator', (st) => st.inventory.push({ kind: 'operator', name: '===', parent: '' }), 'operator ==='],
    ['an extension installed into public', (st) => st.inventory.push({ kind: 'extension', name: 'pg_trgm', parent: '' }), 'extension pg_trgm'],
    ['a collation', (st) => st.inventory.push({ kind: 'collation', name: 'c2', parent: '' }), 'collation c2'],
    ['a default ACL', (st) => st.inventory.push({ kind: 'default-acl', name: 'r', parent: '' }), 'default-acl r'],
    ['an unknown kind of object', (st) => st.inventory.push({ kind: 'something-new', name: 'x', parent: '' }), 'something-new x'],
    ['another user schema', (st) => { st.otherSchemas = ['audit']; }, 'other schemas (audit)'],
    ['an event trigger', (st) => { st.eventTriggers = ['log_ddl']; }, 'event triggers (log_ddl)'],
    ['a publication', (st) => { st.publications = ['pub_all']; }, 'publications (pub_all)'],
    ['the server reporting a different database than the URL names', (st) => { st.db = 'nit_test_other'; }, 'not the "nit_test_x" the URL names'],
    ['the server reporting a database that is not nit_test_*', (st) => { st.db = 'production'; }, 'not named nit_test_*'],
    ['a marker whose rows were deleted', (st) => { st.marker.rows = []; }, 'must hold exactly one row, found 0'],
    ['a marker with two rows', (st) => { st.marker.rows.push({ ...st.marker.rows[0] }); }, 'must hold exactly one row, found 2'],
    ['a marker row of another suite', (st) => { st.marker.rows[0].suite = 'someone-elses-suite'; }, 'different suite'],
    ['a marker row of another version', (st) => { st.marker.rows[0].marker_version = 99; }, 'unknown version'],
    ['a marker created in another database', (st) => { st.marker.rows[0].db_oid = '99999'; }, 'created in a different database'],
    ['a marker written for another incarnation of the schema', (st) => { st.marker.rows[0].schema_oid = '99999'; }, 'replaced since the marker was written'],
    ['a marker copied from another table', (st) => { st.marker.rows[0].marker_table_oid = '99999'; }, 'copied from elsewhere'],
    ['a marker with a tampered nonce', (st) => { st.marker.rows[0].nonce = 'tampered'; }, 'seal does not verify'],
    ['a marker with a forged seal', (st) => { st.marker.rows[0].seal = 'f'.repeat(64); }, 'seal does not verify'],
    ['a marker TABLE with the right name but other columns', (st) => { st.marker.columns = 'id:integer:false'; }, 'does not have the columns this test gives it'],
    ['a marker that is a VIEW with the right name', (st) => { st.marker.relkind = 'v'; }, 'is not an ordinary table'],
    ['the public schema as initdb made it (OID 2200) even with a marker-looking table', (st) => { st.schemaOid = '2200'; }, 'replaced since the marker was written'],
  ];

  test.each(mutations)('refused before anything changes: %s', async (_label, mutate, fragment) => {
    const server = await leftoverServer();
    mutate(server.st);
    const e = await refusal(armOn(server));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(e.message).toContain(fragment);
    expect(mutatesNothing(server.log)).toBe(true);
  });

  test('a marker sealed for a schema that really is OID 2200 is still refused (the bootstrap schema is never ours)', async () => {
    const server = makeServer({ schemaOid: '2200' });
    const identity = { dbOid: server.st.dbOid, schemaOid: '2200', markerTableOid: '17000', nonce: 'n' };
    server.st.marker = { table_oid: '17000', relkind: 'r', columns: G.EXPECTED_MARKER_COLUMNS, rows: [{ marker_version: 1, suite: G.SUITE, db_oid: identity.dbOid, schema_oid: '2200', marker_table_oid: '17000', nonce: 'n', seal: G.computeSeal(identity) }] };
    server.st.inventory.push(...tableObjects(G.MARKER_TABLE, { serial: false, pkey: false }));
    const e = await refusal(armOn(server));
    expect(e.message).toContain('the one initdb created');
  });

  test('a non-empty public schema with NO marker (a real application database, say) is refused', async () => {
    const server = makeServer({ schemaOid: '2200' });
    FIXTURE_TABLES.forEach((t) => server.st.inventory.push(...tableObjects(t)));
    const e = await refusal(armOn(server));
    expect(e.message).toContain('ownership marker table nit_scope_readiness_test_marker is missing');
    expect(mutatesNothing(server.log)).toBe(true);
  });

  test('a table merely NAMED like the marker, inside an otherwise empty-looking schema, is refused', async () => {
    const server = makeServer({ schemaOid: '2200' });
    server.st.inventory.push(...tableObjects(G.MARKER_TABLE, { serial: false, pkey: false }));
    server.st.marker = { table_oid: '17000', relkind: 'r', columns: 'id:integer:false', rows: [] };
    const e = await refusal(armOn(server));
    expect(e.message).toContain('does not have the columns this test gives it');
  });

  test('every reason is reported together, and a long list of unexpected objects is truncated', async () => {
    const server = await leftoverServer();
    server.st.otherSchemas = ['a'];
    for (let i = 0; i < 20; i++) server.st.inventory.push({ kind: 'relation:r', name: `stranger_${i}`, parent: '' });
    const e = await refusal(armOn(server));
    expect(e.reasons.length).toBe(2);
    expect(e.message).toContain('20 object(s)');
    expect(e.message).toContain('and 8 more');
  });
});

// ============================================================================
describe('2a. the connected server must be exactly PostgreSQL 18.6, read from the server and judged before anything else', () => {
  const NO_SQL_CHANGE = /^(DROP|CREATE|ALTER|INSERT|UPDATE|DELETE|TRUNCATE|BEGIN|COMMIT|ROLLBACK)/;
  const refusedAt = async (server) => {
    const e = await refusal(armOn(server));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(e.code).toBe('NOTICE_SCOPE_TEST_GUARD_REFUSED');
    return e;
  };

  test('the agreed target is PostgreSQL 18.6, which is server_version_num 180006', () => {
    expect(G.REQUIRED_SERVER_VERSION).toBe('18.6');
    expect(G.REQUIRED_SERVER_VERSION_NUM).toBe(180006);
    expect(G.REQUIRED_SERVER_VERSION_NUM).toBe(18 * 10000 + 6); // major * 10000 + minor
  });

  test.each([
    ['plain 18.6', '18.6', '180006'],
    ['18.6 with a distribution suffix', '18.6 (Debian 18.6-1.pgdg13+1)', '180006'],
    ['18.6 reported with the number as an integer', '18.6', 180006],
  ])('PostgreSQL 18.6 is accepted: %s', async (_label, text, num) => {
    const server = makeServer({ version: text, versionNum: num });
    const armed = await armOn(server);
    expect(armed.mode).toBe('fresh');
    expect(armed.versionNum).toBe(180006);
    expect(armed.version).toBe(text);
    expect(mutatesNothing(server.log)).toBe(true);
  });

  test.each([
    ['PostgreSQL 16.15 (the sandbox cluster)', '16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)', '160015', 'PostgreSQL 16.15'],
    ['PostgreSQL 16.0', '16.0', '160000', 'PostgreSQL 16.0'],
    ['PostgreSQL 17.0', '17.0', '170000', 'PostgreSQL 17.0'],
    ['PostgreSQL 17.2', '17.2 (Debian 17.2-1.pgdg120+1)', '170002', 'PostgreSQL 17.2'],
    ['PostgreSQL 17.9', '17.9', '170009', 'PostgreSQL 17.9'],
    ['PostgreSQL 19.0', '19.0', '190000', 'PostgreSQL 19.0'],
    ['PostgreSQL 19.1', '19.1', '190001', 'PostgreSQL 19.1'],
    ['PostgreSQL 18.0', '18.0', '180000', 'PostgreSQL 18.0'],
    ['PostgreSQL 18.5 (one minor too old)', '18.5', '180005', 'PostgreSQL 18.5'],
    ['PostgreSQL 18.7 (a different minor)', '18.7', '180007', 'PostgreSQL 18.7'],
    ['PostgreSQL 18.10', '18.10', '180010', 'PostgreSQL 18.10'],
    ['PostgreSQL 15.8', '15.8', '150008', 'PostgreSQL 15.8'],
    ['PostgreSQL 14.13', '14.13', '140013', 'PostgreSQL 14.13'],
    ['PostgreSQL 10.23', '10.23', '100023', 'PostgreSQL 10.23'],
  ])('refused: %s', async (_label, text, num, fragment) => {
    const server = makeServer({ version: text, versionNum: num });
    const e = await refusedAt(server);
    expect(e.message).toContain(`the connected server is ${fragment} (server_version_num ${num})`);
    expect(e.message).toContain('runs only on PostgreSQL 18.6 (server_version_num 180006)');
    expect(e.message).toContain('Nothing was changed');
    // exactly ONE query was sent (the read-only version query), no connection was taken from the pool, nothing was written
    expect(server.log).toEqual(['guard:version']);
    expect(server.connects).toBe(0);
  });

  test.each([
    ['server_version_num missing from the row', undefined],
    ['server_version_num null', null],
    ['server_version_num empty', ''],
    ['server_version_num blank', '  '],
    ['server_version_num not a number', 'abc'],
    ['server_version_num "18"', '18'],
    ['server_version_num "18.6" (the text, not the number)', '18.6'],
    ['server_version_num with trailing text', '180006x'],
    ['server_version_num with a leading space', ' 180006'],
    ['server_version_num with a trailing space', '180006 '],
    ['server_version_num zero', '0'],
    ['server_version_num negative', '-180006'],
    ['server_version_num with seven digits', '1800060'],
    ['server_version_num of PostgreSQL 9.6 (five digits)', '90624'],
    ['server_version_num a fraction', 180006.5],
    ['server_version_num NaN', NaN],
    ['server_version_num Infinity', Infinity],
    ['server_version_num an object', {}],
    ['server_version_num a boolean', true],
  ])('a missing or invalid server version is refused: %s', async (_label, num) => {
    const server = makeServer({ versionNum: num });
    const e = await refusedAt(server);
    expect(e.message).toContain('did not report a valid server_version_num');
    expect(e.message).toContain('runs only on PostgreSQL 18.6');
    expect(server.log).toEqual(['guard:version']);
    expect(server.connects).toBe(0);
  });

  test.each([
    ['server_version missing from the row', undefined],
    ['server_version null', null],
    ['server_version empty', ''],
    ['server_version not a version', 'abc'],
    ['server_version "18" (no minor)', '18'],
    ['server_version starting with a word', 'PostgreSQL 18.6'],
    ['server_version of a development build', '18devel'],
  ])('a number that says 18.6 is not enough without a matching server_version text: %s', async (_label, text) => {
    const server = makeServer({ version: text, versionNum: '180006' });
    const e = await refusedAt(server);
    expect(e.message).toContain('did not report a usable server_version');
    expect(server.log).toEqual(['guard:version']);
  });

  test.each([
    ['text 17.2 with the number of 18.6', '17.2', '180006', 'disagree'],
    ['text 18.6 with the number of 17.2', '18.6', '170002', 'disagree'],
    ['text 18.7 with the number of 18.6', '18.7', '180006', 'disagree'],
    ['text 16.15 with the number of 18.6', '16.15', '180006', 'disagree'],
  ])('two version readings that disagree are refused: %s', async (_label, text, num, fragment) => {
    const server = makeServer({ version: text, versionNum: num });
    const e = await refusedAt(server);
    expect(e.message).toContain(fragment);
    expect(server.log).toEqual(['guard:version']);
  });

  test('a server that returns no row at all is refused, not crashed on', async () => {
    const server = makeServer({ noVersionRow: true });
    const e = await refusedAt(server);
    expect(e.message).toContain('did not report its version');
    expect(server.log).toEqual(['guard:version']);
  });

  test('the version is judged FIRST: with a wrong version and every other problem present, only the one version query is ever sent', async () => {
    const server = await leftoverServer(); // built while the (fake) server still reports 18.6, then it is switched to 16.15
    server.st.version = '16.15';
    server.st.versionNum = '160015';
    server.st.otherSchemas = ['audit'];
    server.st.eventTriggers = ['log_ddl'];
    server.st.inventory.push(...tableObjects('customers'));
    server.log.length = 0;
    const e = await refusedAt(server);
    expect(e.message).toContain('PostgreSQL 16.15');
    expect(server.log).toEqual(['guard:version']); // no inventory, no schema, no marker was read
  });

  test('the version comes from the server row and from nothing else: the URL, the environment and the database name cannot supply it', async () => {
    const url18 = G.parseTarget('postgres://u:pw@localhost:5432/nit_test_x?application_name=postgres18.6', CONFIRM);
    const server = makeServer({ version: '17.2', versionNum: '170002', db: 'nit_test_x' });
    const e = await refusal(G.arm((s, p) => server.query(s, p), url18)); // a URL that "claims" 18.6 changes nothing
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(e.message).toContain('PostgreSQL 17.2');
    const db18 = G.parseTarget('postgres://u:pw@localhost:5432/nit_test_pg18_6', { NOTICE_SCOPE_TEST_CONFIRM_DESTROY: 'destroy-all-data-in:nit_test_pg18_6' });
    const server2 = makeServer({ db: 'nit_test_pg18_6', version: '16.15', versionNum: '160015' });
    const e2 = await refusal(G.arm((s, p) => server2.query(s, p), db18)); // nor does a database called ..._pg18_6
    expect(e2.message).toContain('PostgreSQL 16.15');
  });

  test('checkServerVersion is a pure function with one accepted answer', () => {
    expect(G.checkServerVersion({ version: '18.6', version_num: '180006' })).toEqual([]);
    expect(G.checkServerVersion({ version: '18.6 (Debian 18.6-1.pgdg13+1)', version_num: 180006 })).toEqual([]);
    ['undefined', null, 'x', 42, []].forEach((v) => expect(G.checkServerVersion(v === 'undefined' ? undefined : v).length).toBe(1));
    expect(G.checkServerVersion({ version: '17.2', version_num: '170002' })).toHaveLength(1);
    expect(G.checkServerVersion({ version: '18.6', version_num: '170002' })).toHaveLength(2);
    // the identity rule is separate and is judged only after the version was accepted
    expect(G.identityReasons({ db: 'nit_test_x', su: false, db_oid: '16401' }, TARGET)).toEqual([]);
    expect(G.identityReasons({ db: 'nit_prod' }, TARGET)).toHaveLength(2); // not the URL's database, and not named nit_test_*
    expect(G.identityReasons(undefined, TARGET)).toHaveLength(1);
    expect(G.serverReasons).toBe(undefined); // the old combined rule no longer exists
  });

  // ── nothing destructive can follow a refusal ─────────────────────────────────────────────────────────────────────
  const REFUSED_SERVERS = [
    ['PostgreSQL 16', { version: '16.15', versionNum: '160015' }],
    ['PostgreSQL 17', { version: '17.2', versionNum: '170002' }],
    ['PostgreSQL 19', { version: '19.0', versionNum: '190000' }],
    ['a missing version', { versionNum: undefined }],
    ['an invalid version', { versionNum: 'garbage' }],
  ];

  test.each(REFUSED_SERVERS)('after a version refusal (%s) neither destructive function can be used: no SQL, no connection, no change', async (_label, version) => {
    const server = makeServer(version);
    const before = JSON.stringify(server.st);
    const e = await refusedAt(server);
    expect(e instanceof G.GuardRefusal).toBe(true);
    const armed = undefined; // what the integration test is left with: arm() threw, so `armed` was never assigned
    const r1 = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    const r2 = await refusal(G.cleanupPublicSchema(server.pool, armed));
    expect(r1 instanceof G.GuardRefusal).toBe(true);
    expect(r2 instanceof G.GuardRefusal).toBe(true);
    // what a careless caller might try: the refusal itself, or an object that merely looks armed
    const lookalike = { target: TARGET, mode: 'fresh', version: '18.6', versionNum: 180006, isSuper: true, dbOid: '16401', schemaOid: '2200', expectMarker: false };
    for (const bogus of [e, lookalike, {}, null, 'armed']) {
      expect((await refusal(G.resetPublicSchema(server.pool, bogus, FIXTURE_SQL))) instanceof G.GuardRefusal).toBe(true);
      expect((await refusal(G.cleanupPublicSchema(server.pool, bogus))) instanceof G.GuardRefusal).toBe(true);
    }
    expect(server.log).toEqual(['guard:version']);          // only the one read-only version query ever ran
    expect(server.log.some((l) => NO_SQL_CHANGE.test(l))).toBe(false);
    expect(server.connects).toBe(0);                        // no connection was even taken for a transaction
    expect(server.released).toEqual([]);
    expect(JSON.stringify(server.st)).toBe(before);         // the database model is exactly as it was
  });

  test.each([
    ['PostgreSQL 17.2', '17.2', '170002', 'PostgreSQL 17.2'],
    ['PostgreSQL 19.0', '19.0', '190000', 'PostgreSQL 19.0'],
    ['PostgreSQL 18.7', '18.7', '180007', 'PostgreSQL 18.7'],
    ['an unreadable version', 'x', 'x', 'did not report a valid server_version_num'],
  ])('a server that stops being 18.6 AFTER arming (%s) is caught inside the destructive transaction: nothing is dropped', async (_label, text, num, fragment) => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    for (const operation of [
      () => G.resetPublicSchema(server.pool, armed, FIXTURE_SQL),
      () => G.cleanupPublicSchema(server.pool, armed),
    ]) {
      server.st.version = '18.6'; server.st.versionNum = '180006';
      const before = JSON.stringify(server.st);
      server.st.version = text; server.st.versionNum = num; // the connection now reaches a different server
      server.log.length = 0;
      server.released.length = 0;
      const e = await refusal(operation());
      expect(e instanceof G.GuardRefusal).toBe(true);
      expect(e.message).toContain(fragment);
      expect(server.log.includes('DROP SCHEMA public')).toBe(false);
      expect(server.log.includes('CREATE SCHEMA public')).toBe(false);
      expect(server.log.some((l) => /^(CREATE|INSERT|ALTER|COMMIT)/.test(l))).toBe(false);
      expect(server.log).toEqual(['BEGIN', 'guard:version', 'ROLLBACK']); // refused at the version stage: no identity, no catalog, no DROP
      expect(server.released).toEqual([false]);
      server.st.version = '18.6'; server.st.versionNum = '180006';
      expect(JSON.stringify(server.st)).toBe(before);        // schema, objects and marker untouched
    }
  });

  test('a database renamed after arming is caught the same way (the server-side name is re-read inside the transaction)', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    server.st.db = 'nit_test_other';
    server.log.length = 0;
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(e.message).toContain('not the "nit_test_x" the URL names');
    expect(server.log.includes('DROP SCHEMA public')).toBe(false);
  });

  test('sanity: with the version back at 18.6 the very same armed state proceeds (the refusals above are caused by the version alone)', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    server.st.version = '17.2'; server.st.versionNum = '170002';
    expect((await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL))) instanceof G.GuardRefusal).toBe(true);
    server.st.version = '18.6'; server.st.versionNum = '180006';
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    expect(server.st.marker.rows).toHaveLength(1);
  });
});

// ============================================================================
describe('2b. the server is queried in two stages: a version-only preflight, then (only if accepted) its identity', () => {
  const CATALOG_OR_SESSION = /pg_roles|pg_database|pg_namespace|pg_class|pg_catalog|information_schema|current_database|current_user|session_user|\bFROM\b|\bJOIN\b|\bWHERE\b/i;
  const clear = (server) => { server.log.length = 0; server.sqls.length = 0; server.released.length = 0; };
  const normalised = (sql) => sql.replace(/\/\*.*?\*\//g, '').replace(/\s+/g, ' ').trim();

  // ── the two statements themselves ───────────────────────────────────────────────────────────────────────────────
  test('STAGE A is exactly one statement that reads the two version settings and nothing else', () => {
    expect(normalised(G.SQL.version)).toMatch(/^SELECT current_setting\('server_version'\) AS version, current_setting\('server_version_num'\) AS version_num$/);
    expect(G.SQL.version.match(/current_setting\('([a-z_]+)'\)/g)).toEqual(["current_setting('server_version')", "current_setting('server_version_num')"]);
    expect(CATALOG_OR_SESSION.test(G.SQL.version)).toBe(false);   // no pg_roles, no pg_database, no information_schema, no catalog, no current_database()
    expect(G.SQL.version.includes(';')).toBe(false);              // one statement
  });

  test('STAGE B holds the identity (database, OID, role privileges) and no version setting; no other statement reads the version', () => {
    expect(G.SQL.identity).toMatch(/current_database\(\)/);
    expect(G.SQL.identity).toMatch(/pg_roles/);
    expect(G.SQL.identity).toMatch(/pg_database/);
    expect(G.SQL.identity).toMatch(/rolsuper/);
    expect(/server_version/.test(G.SQL.identity)).toBe(false);
    Object.entries(G.SQL).filter(([k]) => k !== 'version').forEach(([, sql]) => expect(/server_version/.test(sql)).toBe(false));
    expect(Object.keys(G.SQL).includes('server')).toBe(false);    // the old combined statement no longer exists
  });

  // ── what arm() sends ────────────────────────────────────────────────────────────────────────────────────────────
  test('the FIRST statement arm() sends is the version-only query, on a supported and on an unsupported server alike', async () => {
    for (const v of [{}, { version: '16.15', versionNum: '160015' }, { version: '19.0', versionNum: '190000' }, { versionNum: undefined }]) {
      const server = makeServer(v);
      await attempt(() => armOn(server));
      expect(server.sqls[0]).toBe(G.SQL.version);
      expect(server.log[0]).toBe('guard:version');
    }
  });

  test.each([
    ['PostgreSQL 16', { version: '16.15', versionNum: '160015' }],
    ['PostgreSQL 17', { version: '17.2', versionNum: '170002' }],
    ['PostgreSQL 19', { version: '19.0', versionNum: '190000' }],
    ['PostgreSQL 18.5', { version: '18.5', versionNum: '180005' }],
    ['a missing version', { versionNum: undefined }],
    ['an invalid version', { versionNum: 'garbage' }],
    ['no row at all', { noVersionRow: true }],
  ])('%s: arm() stops after the first query: no pg_roles, pg_database or other catalog statement is ever sent, and no identity', async (_label, v) => {
    const server = makeServer(v);
    const e = await refusal(armOn(server));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(server.sqls).toEqual([G.SQL.version]);                 // exactly one statement, and it is the version-only one
    expect(server.log).toEqual(['guard:version']);
    expect(server.sqls.some((t) => CATALOG_OR_SESSION.test(t))).toBe(false);
    expect(server.log.includes('guard:identity')).toBe(false);
    expect(server.connects).toBe(0);
  });

  test('a server that fails loudly on ANY later statement is never asked one: the refusal is the guard\'s, not a crash', async () => {
    for (const v of [{ version: '16.15', versionNum: '160015' }, { version: '17.2', versionNum: '170002' }, { version: '19.0', versionNum: '190000' }, { versionNum: 'x' }]) {
      const server = makeServer({ ...v, onlyVersionQueries: true });
      const e = await refusal(armOn(server));
      expect(e instanceof G.GuardRefusal).toBe(true);             // a QUERY SENT AFTER A REFUSED VERSION error would not be one
      expect(String(e.message).includes('QUERY SENT')).toBe(false);
    }
  });

  test('PostgreSQL 18.6 proceeds: the identity query is sent second, and only then the catalogs', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    expect(armed.mode).toBe('fresh');
    expect(server.log.slice(0, 3)).toEqual(['guard:version', 'guard:identity', 'guard:public-schema']);
    expect(server.sqls[0]).toBe(G.SQL.version);
    expect(server.sqls[1]).toBe(G.SQL.identity);
    expect(server.log.filter((l) => l === 'guard:version')).toHaveLength(1);    // asked once, not repeated
    expect(server.log.filter((l) => l === 'guard:identity')).toHaveLength(1);
    // nothing before the identity query touched a catalog or the session
    expect(server.sqls.slice(0, 1).some((t) => CATALOG_OR_SESSION.test(t))).toBe(false);
    expect(mutatesNothing(server.log)).toBe(true);
  });

  test('the identity read after an accepted version still decides: its database, OID and role flow into the armed state', async () => {
    const server = makeServer({ su: true, dbOid: '16999' });
    const armed = await armOn(server);
    expect(armed.dbOid).toBe('16999');
    expect(armed.isSuper).toBe(true);
    expect(armed.versionNum).toBe(180006);
    const wrongDb = makeServer({ db: 'nit_prod' });
    const e = await refusal(armOn(wrongDb));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(e.message).toContain('the server reports database "nit_prod", not the "nit_test_x" the URL names');
    expect(wrongDb.log.slice(0, 2)).toEqual(['guard:version', 'guard:identity']);
    expect(mutatesNothing(wrongDb.log)).toBe(true);
    const noIdentity = makeServer({ noIdentityRow: true });
    const e2 = await refusal(armOn(noIdentity));
    expect(e2.message).toContain('did not report which database it is');
    expect(noIdentity.log.slice(0, 2)).toEqual(['guard:version', 'guard:identity']);
  });

  test('an identity row cannot carry its own version: the version that was judged is the one that is recorded', async () => {
    const server = makeServer({ identityExtra: { version: '16.15', version_num: '160015' } });
    const armed = await armOn(server);
    expect(armed.versionNum).toBe(180006);
    expect(armed.version).toBe('18.6');
  });

  test('takeSnapshot() on a refused version holds the version and its reasons only; evaluate() reports nothing about the identity or the catalogs', async () => {
    const server = makeServer({ version: '16.15', versionNum: '160015', db: 'nit_prod', otherSchemas: ['audit'], onlyVersionQueries: true });
    const snap = await G.takeSnapshot((s, p) => server.query(s, p));
    expect(server.log).toEqual(['guard:version']);
    expect(snap.versionReasons).toHaveLength(1);
    expect(snap.server).toBe(undefined);
    expect(snap.identity).toBe(undefined);
    const verdict = G.evaluate(snap, TARGET);
    expect(verdict.mode).toBe(null);
    expect(verdict.reasons).toEqual(snap.versionReasons);          // the wrong database and the extra schema were never read, so are not mentioned
  });

  // ── the same sequence inside every destructive transaction ─────────────────────────────────────────────────────
  test('reset on 18.6: BEGIN, version-only query, identity, catalogs, ownership re-check, and only then DROP SCHEMA', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    clear(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    expect(server.log[0]).toBe('BEGIN');
    expect(server.log[1]).toBe('guard:version');
    expect(server.log[2]).toBe('guard:identity');
    expect(server.log[3]).toBe('guard:public-schema');
    expect(server.sqls[1]).toBe(G.SQL.version);
    expect(server.sqls[2]).toBe(G.SQL.identity);
    expect(CATALOG_OR_SESSION.test(server.sqls[1])).toBe(false);
    const iDrop = server.log.indexOf('DROP SCHEMA public');
    expect(iDrop).toBeGreaterThan(0);
    ['guard:version', 'guard:identity', 'guard:public-schema', 'guard:other-schemas', 'guard:inventory', 'guard:marker-shape']
      .forEach((tag) => expect(server.log.indexOf(tag)).toBeLessThan(iDrop));
    expect(server.log[server.log.length - 1]).toBe('COMMIT');
  });

  test('cleanup follows the same order', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    clear(server);
    await G.cleanupPublicSchema(server.pool, armed);
    expect(server.log.slice(0, 4)).toEqual(['BEGIN', 'guard:version', 'guard:identity', 'guard:public-schema']);
    expect(server.log.indexOf('guard:version')).toBeLessThan(server.log.indexOf('DROP SCHEMA public'));
  });

  test.each([
    ['PostgreSQL 16', { version: '16.15', versionNum: '160015' }],
    ['PostgreSQL 17', { version: '17.2', versionNum: '170002' }],
    ['PostgreSQL 19', { version: '19.0', versionNum: '190000' }],
    ['PostgreSQL 18.7', { version: '18.7', versionNum: '180007' }],
    ['an unreadable version', { versionNum: 'x' }],
  ])('a version change during the re-check (%s): BEGIN, the version-only query, ROLLBACK. No identity, no catalog, no DROP SCHEMA', async (_label, v) => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    for (const operation of [
      () => G.resetPublicSchema(server.pool, armed, FIXTURE_SQL),
      () => G.cleanupPublicSchema(server.pool, armed),
    ]) {
      server.st.version = '18.6'; server.st.versionNum = '180006';
      const before = JSON.stringify(server.st);
      Object.assign(server.st, { version: v.version, versionNum: v.versionNum, onlyVersionQueries: true }); // the connection now reaches another server
      clear(server);
      const e = await refusal(operation());
      expect(e instanceof G.GuardRefusal).toBe(true);              // not a crash on a later statement
      expect(server.log).toEqual(['BEGIN', 'guard:version', 'ROLLBACK']);
      expect(server.sqls[1]).toBe(G.SQL.version);
      expect(server.log.includes('guard:identity')).toBe(false);
      expect(server.log.includes('DROP SCHEMA public')).toBe(false);
      expect(server.released).toEqual([false]);                    // the connection is returned normally after the ROLLBACK
      Object.assign(server.st, { version: '18.6', versionNum: '180006' }); delete server.st.onlyVersionQueries;
      expect(JSON.stringify(server.st)).toBe(before);              // nothing was dropped or changed
    }
  });

  test('a version change followed by a failing ROLLBACK still sends nothing destructive, and the connection is destroyed, not reused', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    Object.assign(server.st, { version: '17.2', versionNum: '170002' });
    server.setFailRollback(true);
    clear(server);
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(server.log).toEqual(['BEGIN', 'guard:version', 'ROLLBACK']);
    expect(server.released).toEqual([true]);
  });

  test('a database renamed during the re-check is caught at the identity stage, still before DROP SCHEMA', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    server.st.db = 'nit_test_other';
    clear(server);
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(server.log.slice(0, 3)).toEqual(['BEGIN', 'guard:version', 'guard:identity']);
    expect(server.log.includes('DROP SCHEMA public')).toBe(false);
    expect(server.log[server.log.length - 1]).toBe('ROLLBACK');
  });
});

// ============================================================================
describe('3. destructive operations run only behind a fresh, passing check', () => {
  test('reset on an empty schema: re-check first, then DROP, CREATE, marker, fixture, COMMIT; the result is accepted as owned', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    server.log.length = 0;
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    const log = server.log;
    expect(log[0]).toBe('BEGIN');
    const drop = log.indexOf('DROP SCHEMA public');
    expect(drop).toBeGreaterThan(0);
    expect(log.slice(0, drop).filter((l) => l === 'guard:inventory')).toHaveLength(1); // the re-check ran before the DROP
    expect(log.indexOf('CREATE SCHEMA public')).toBeGreaterThan(drop);
    expect(log.indexOf('guard:marker-insert')).toBeGreaterThan(log.indexOf('CREATE SCHEMA public'));
    expect(log[log.length - 1]).toBe('COMMIT');
    expect(server.released).toEqual([false]);
    expect(armed.expectMarker).toBe(true);
    expect(armed.schemaOid).toBe(server.st.schemaOid);
    expect(armed.schemaOid).not.toBe('2200');
    // and a later process would accept what this left behind (crash recovery)
    expect((await armOn(server)).mode).toBe('owned');
  });

  test('every reset replaces the schema with a NEW OID and re-seals the marker for it', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    const first = server.st.schemaOid;
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    expect(server.st.schemaOid).not.toBe(first);
    expect(server.st.marker.rows).toHaveLength(1);
    expect(server.st.marker.rows[0].schema_oid).toBe(server.st.schemaOid);
  });

  test('an object that appears after arming stops the next reset: nothing is dropped, the transaction is rolled back', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    server.st.inventory.push(...tableObjects('customers')); // someone adds real data between two tests
    const before = JSON.stringify(server.st);
    server.log.length = 0;
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(e.message).toContain('relation:r customers');
    expect(server.log.includes('DROP SCHEMA public')).toBe(false);
    expect(server.log).toContain('ROLLBACK');
    expect(JSON.stringify(server.st)).toBe(before);
    expect(server.released).toContain(false);
  });

  test('a public schema replaced by someone else after arming (new OID) stops the reset', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    server.st.schemaOid = '77777'; // dropped and re-created behind our back
    server.log.length = 0; // only what the refused reset does is of interest
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(server.log.includes('DROP SCHEMA public')).toBe(false);
  });

  test('an empty schema that gains objects after arming stops the first reset', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    server.st.inventory.push(...tableObjects('customers'));
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(server.log.includes('DROP SCHEMA public')).toBe(false);
  });

  test('a marker that disappears after arming stops the reset', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    server.st.inventory = []; // everything emptied by someone else
    server.st.marker = null;
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(e.message).toContain('emptied by someone else');
  });

  test('a fixture that fails half-way rolls the whole replacement back: the previous schema, objects and marker are intact', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    const before = JSON.stringify(server.st);
    const armedBefore = JSON.stringify({ s: armed.schemaOid, m: armed.expectMarker });
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FAILING_FIXTURE_SQL));
    expect(String(e.message)).toContain('fixture failed half-way');
    expect(JSON.stringify(server.st)).toBe(before);
    expect(JSON.stringify({ s: armed.schemaOid, m: armed.expectMarker })).toBe(armedBefore);
    expect((await armOn(server)).mode).toBe('owned');
  });

  test('if ROLLBACK itself fails the connection is destroyed, not returned to the pool', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    server.released.length = 0;
    server.setFailRollback(true);
    const e = await refusal(G.resetPublicSchema(server.pool, armed, FAILING_FIXTURE_SQL));
    expect(String(e.message)).toContain('fixture failed half-way'); // the ORIGINAL error, not the rollback failure
    expect(server.released).toEqual([true]);
  });

  test('a hand-made "armed" object is refused and sends no SQL at all', async () => {
    const server = makeServer();
    const forged = { target: TARGET, mode: 'fresh', schemaOid: '2200', expectMarker: false };
    const e = await refusal(G.resetPublicSchema(server.pool, forged, FIXTURE_SQL));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(server.log).toEqual([]);
    const e2 = await refusal(G.cleanupPublicSchema(server.pool, undefined));
    expect(e2 instanceof G.GuardRefusal).toBe(true);
    expect(server.log).toEqual([]);
  });

  test('cleanup leaves an EMPTY schema with no marker, which the next run accepts as a first run', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    await G.cleanupPublicSchema(server.pool, armed);
    expect(server.st.inventory).toEqual([]);
    expect(server.st.marker).toBe(null);
    expect(armed.expectMarker).toBe(false);
    const next = await armOn(server);
    expect(next.mode).toBe('fresh');
  });

  test('cleanup refuses, and leaves the database as found, when something foreign is in the schema', async () => {
    const server = makeServer();
    const armed = await armOn(server);
    await G.resetPublicSchema(server.pool, armed, FIXTURE_SQL);
    server.st.inventory.push(...tableObjects('customers'));
    const before = JSON.stringify(server.st);
    server.log.length = 0; // only what the refused cleanup does is of interest
    const e = await refusal(G.cleanupPublicSchema(server.pool, armed));
    expect(e instanceof G.GuardRefusal).toBe(true);
    expect(JSON.stringify(server.st)).toBe(before);
    expect(server.log.includes('DROP SCHEMA public')).toBe(false);
  });
});

// ============================================================================
describe('4. fault injection: a SQL error or a no-op is never a successful fault', () => {
  // A fake server for the runner: the fault statement is applied by `apply`, which may throw or change the fingerprint.
  function fakeFaultPool(apply, { failRollback = false } = {}) {
    const log = [];
    const released = [];
    const fp = { value: 'A', n: 0 };
    return {
      log, released, fp,
      async connect() {
        return {
          async query(sql) {
            const text = String(sql);
            if (text === 'BEGIN') { log.push('BEGIN'); return { rows: [] }; }
            if (text === 'ROLLBACK') { log.push('ROLLBACK'); if (failRollback) throw new Error('lost'); return { rows: [] }; }
            if (text.includes('fault:fingerprint')) { log.push('FINGERPRINT'); return { rows: [{ fp: fp.value, n: 9 }] }; }
            log.push('FAULT');
            return apply(text, fp);
          },
          release(d) { released.push(!!d); },
        };
      },
    };
  }
  const inspect = (state) => ({ inspectState: async () => state });
  const sqlError = (code, message) => Object.assign(new Error(message), { code });

  test('a syntax error is FAULT_SQL_FAILED with its SQLSTATE, whatever state was expected', async () => {
    for (const want of ['PARTIAL', 'INVALID', 'INSTALLED', 'NOT_INSTALLED']) {
      const pool = fakeFaultPool(() => { throw sqlError('42601', 'syntax error at or near "TABLEnotices"'); });
      const o = await runFaultCase(pool, ['x', 'ALTER TABLEnotices DROP CONSTRAINT notices_scope_check', want], inspect(want));
      expect(o.status).toBe(FAULT_STATUS.FAULT_SQL_FAILED);
      expect(o.detail).toContain('42601');
      expect(o.detail).toContain('malformed or stale SQL');
    }
  });

  test('an undefined table or column (a stale statement) is reported as malformed or stale SQL too', async () => {
    for (const code of ['42P01', '42703', '42704', '42710']) {
      const pool = fakeFaultPool(() => { throw sqlError(code, 'boom'); });
      const o = await runFaultCase(pool, ['x', 'DROP INDEX idx_missing', 'PARTIAL'], inspect('PARTIAL'));
      expect(o.status).toBe(FAULT_STATUS.FAULT_SQL_FAILED);
      expect(o.detail).toContain(code);
    }
  });

  test('any other database error (a refused fault) is FAULT_SQL_FAILED as well, and an error without a SQLSTATE is not swallowed', async () => {
    let pool = fakeFaultPool(() => { throw sqlError('23514', 'check violation'); });
    let o = await runFaultCase(pool, ['x', 'ALTER TABLE notices ALTER COLUMN scope_level SET NOT NULL', 'INVALID'], inspect('INVALID'));
    expect(o.status).toBe(FAULT_STATUS.FAULT_SQL_FAILED);
    expect(o.detail).toContain('the database refused the fault');
    pool = fakeFaultPool(() => { throw new Error('socket hang up'); });
    o = await runFaultCase(pool, ['x', 'DROP INDEX idx_notices_county_id', 'PARTIAL'], inspect('PARTIAL'));
    expect(o.status).toBe(FAULT_STATUS.FAULT_SQL_FAILED);
    expect(o.detail).toContain('no-sqlstate');
  });

  test('a statement that ran but changed nothing is NO_EFFECT, even when the expected state happens to match', async () => {
    const pool = fakeFaultPool(() => ({ rows: [] })); // fingerprint stays 'A'
    const o = await runFaultCase(pool, ['x', 'DROP INDEX IF EXISTS idx_that_is_not_there', 'INSTALLED'], inspect('INSTALLED'));
    expect(o.status).toBe(FAULT_STATUS.NO_EFFECT);
  });

  test('the control must change nothing, and a real change in the control is reported', async () => {
    let pool = fakeFaultPool(() => ({ rows: [] }));
    let o = await runFaultCase(pool, ['control', CONTROL_SQL, 'INSTALLED'], inspect('INSTALLED'));
    expect(o.status).toBe(FAULT_STATUS.OK);
    pool = fakeFaultPool((_s, fp) => { fp.value = 'B'; return { rows: [] }; });
    o = await runFaultCase(pool, ['control', CONTROL_SQL, 'INSTALLED'], inspect('INSTALLED'));
    expect(o.status).toBe(FAULT_STATUS.NO_EFFECT);
  });

  test('a fault that changes the catalog and is classified as expected is OK; as something else, MISCLASSIFIED (the expectation is not adjusted)', async () => {
    const change = (_s, fp) => { fp.value = 'B'; return { rows: [] }; };
    let o = await runFaultCase(fakeFaultPool(change), ['x', 'DROP INDEX idx_notices_county_id', 'PARTIAL'], inspect('PARTIAL'));
    expect(o.status).toBe(FAULT_STATUS.OK);
    o = await runFaultCase(fakeFaultPool(change), ['x', 'DROP INDEX idx_notices_county_id', 'PARTIAL'], inspect('INVALID'));
    expect(o.status).toBe(FAULT_STATUS.MISCLASSIFIED);
    expect(o.detail).toBe('got INVALID, want PARTIAL');
    expect(describeOutcome(o)).toBe('x: MISCLASSIFIED - got INVALID, want PARTIAL');
  });

  test('an inspector that throws is INSPECT_FAILED, not a classification', async () => {
    const change = (_s, fp) => { fp.value = 'B'; return { rows: [] }; };
    const o = await runFaultCase(fakeFaultPool(change), ['x', 'DROP INDEX idx_notices_county_id', 'PARTIAL'], { inspectState: async () => { throw sqlError('XX000', 'inspector broke'); } });
    expect(o.status).toBe(FAULT_STATUS.INSPECT_FAILED);
  });

  test('every case is rolled back and its connection released; a failed ROLLBACK destroys the connection', async () => {
    let pool = fakeFaultPool(() => { throw sqlError('42601', 'syntax'); });
    await runFaultCase(pool, ['x', 'SELEC 1', 'PARTIAL'], inspect('PARTIAL'));
    expect(pool.log[0]).toBe('BEGIN');
    expect(pool.log[pool.log.length - 1]).toBe('ROLLBACK');
    expect(pool.released).toEqual([false]);
    pool = fakeFaultPool(() => ({ rows: [] }), { failRollback: true });
    await runFaultCase(pool, ['x', 'SELECT 2', 'INSTALLED'], inspect('INSTALLED'));
    expect(pool.released).toEqual([true]);
  });

  test('the fingerprint covers the catalog rows of the scope objects (columns, defaults, constraints, triggers, indexes, function)', () => {
    ['pg_attribute', 'pg_attrdef', 'pg_constraint', 'pg_trigger', 'pg_index', 'pg_proc', 'to_jsonb(', 'pg_get_triggerdef', 'pg_get_constraintdef', 'pg_get_indexdef'].forEach((f) => expect(FINGERPRINT_SQL).toContain(f));
  });

  test('the fault table: 60 unique cases, one control, expected states unchanged, two superuser-only cases', () => {
    expect(FAULTS).toHaveLength(60);
    expect(new Set(FAULTS.map((f) => f[0])).size).toBe(60);
    expect(FAULTS.filter((f) => f[1] === CONTROL_SQL)).toHaveLength(1);
    expect(FAULTS.every((f) => ['INSTALLED', 'PARTIAL', 'INVALID', 'NOT_INSTALLED'].includes(f[2]))).toBe(true);
    expect(FAULTS.filter((f) => f[3]).map((f) => f[0])).toEqual(['index marked invalid (superuser)', 'index not ready (superuser)']);
    const counts = {};
    FAULTS.forEach((f) => { counts[f[2]] = (counts[f[2]] || 0) + 1; });
    expect(counts).toEqual({ INSTALLED: 6, PARTIAL: 12, NOT_INSTALLED: 1, INVALID: 41 }); // pinned: an expected classification cannot be edited without this test failing
  });
});

// ============================================================================
describe('5. SQL lint: no glued, unknown or non-standard word in the integration test or its fault cases', () => {
  const GOOD_CHECK_PLACEHOLDER = '${GOOD_CHECK}';

  test.each([
    ['SELECT 1 FROM pg_rolesWHERE rolname = current_user', 'pg_rolesWHERE', 'pg_roles + WHERE'],
    ['ALTER TABLE notices ADDCOLUMN constituency_id INT', 'ADDCOLUMN', 'ADD + COLUMN'],
    ['SELECT 1 FROM notices WHERE ward_id ISNULL', 'ISNULL', 'write IS NULL'],
    ['ALTER TABLEnotices ADD COLUMN scope_level VARCHAR', 'TABLEnotices', 'TABLE + notices'],
    ['ALTERTABLE notices ADD COLUMN scope_level VARCHAR', 'ALTERTABLE', 'ALTER + TABLE'],
    ['CREATE INDEX idx_notices_county_idON notices(county_id)', 'idx_notices_county_idON', 'idx_notices_county_id + ON'],
  ])('each reported defect is detected: %s', (sql, word, hint) => {
    const f = L.lintSql(sql);
    expect(f.some((x) => x.includes(word) && x.includes(hint))).toBe(true);
  });

  test('a placeholder glued to the word before or after it is detected; a separated one and "${t}_suffix" are not', () => {
    expect(L.lintSql(`ALTER TABLE notices ADD CONSTRAINT notices_scope_check${GOOD_CHECK_PLACEHOLDER}`).some((x) => x.includes('glued to the text before'))).toBe(true);
    expect(L.lintSql(`ALTER TABLE notices ADD CONSTRAINT notices_scope_check ${GOOD_CHECK_PLACEHOLDER}NOT VALID`).some((x) => x.includes('glued to the text after'))).toBe(true);
    expect(L.lintSql(`ALTER TABLE notices ADD CONSTRAINT notices_scope_check ${GOOD_CHECK_PLACEHOLDER} NOT VALID`)).toEqual([]);
    expect(L.lintSql('ALTER TABLE ${t} ADD CONSTRAINT ${t}_ward_id_fk FOREIGN KEY (ward_id) REFERENCES wards(id)')).toEqual([]);
    expect(L.lintSql('SELECT ward_id FROM ${t}')).toEqual([]);
  });

  test('an unknown word is reported (a typo, or a new identifier that must be added on purpose); string literals and comments are ignored', () => {
    expect(L.lintSql('SELECT titel FROM notices').some((x) => x.includes('"titel" is not a known'))).toBe(true);
    expect(L.lintSql("SELECT title FROM notices WHERE title = 'anything glued ALTERTABLE here' -- trailing comment ADDCOLUMN")).toEqual([]);
    expect(L.lintSql('SELECT title FROM notices WHERE ward_id IS NULL AND county_id IS NOT NULL')).toEqual([]);
  });

  test('the source scanner reads strings, template literals and nested ${} and ignores comments; it reports an unterminated literal', () => {
    const src = "const a = 'ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20)'; // ALTERTABLE in a comment\n/* DROPTABLE in a block comment */\nconst b = `DROP INDEX ${x ? `a` : 'b'} ON notices`;\nconst c = 'a title';";
    const r = L.scanLiterals(src);
    expect(r.complete).toBe(true);
    expect(r.literals.map((l) => l.text)).toEqual(['ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20)', 'DROP INDEX ${...} ON notices', 'a title']);
    expect(L.scanLiterals("const a = 'unterminated").complete).toBe(false);
    const linted = L.lintSource(src);
    expect(linted.statements).toBe(2);
    expect(linted.findings.map((f) => f.finding)).toEqual([]);
  });

  test('all 60 fault statements, as evaluated, are clean', () => {
    const findings = [];
    FAULTS.forEach((f) => L.lintSql(f[1]).forEach((x) => findings.push(`${f[0]}: ${x}`)));
    expect(findings).toEqual([]);
  });

  test('the fault-case source (templates with placeholders) is clean', () => {
    const r = L.lintSource(read('test-support/notice-scope-fault-cases.js'));
    expect(r.complete).toBe(true);
    expect(r.statements).toBeGreaterThan(40);
    expect(r.findings.map((f) => `L${f.line} ${f.finding}`)).toEqual([]);
  });

  test('the integration test source is clean: every SQL statement in it has only known words and no glued placeholder', () => {
    const r = L.lintSource(read('__tests__/notice-scope-readiness.pg.test.js'));
    expect(r.complete).toBe(true);
    expect(r.statements).toBeGreaterThan(55);
    expect(r.findings.map((f) => `L${f.line} ${f.finding}`)).toEqual([]);
  });

  test('none of the reported malformed forms appears anywhere in the integration test, the fault cases or the support code', () => {
    const forms = /pg_rolesWHERE|ADDCOLUMN|ISNULL|NOTNULL|ALTER TABLE[a-z_]|ALTERTABLE|idx_notices_county_idON/;
    ['__tests__/notice-scope-readiness.pg.test.js', 'test-support/notice-scope-fault-cases.js', 'test-support/notice-scope-fault-runner.js', 'test-support/notice-scope-pg-guard.js']
      .forEach((rel) => {
        const bad = read(rel).split('\n').map((line, i) => (forms.test(line) ? `${rel}:${i + 1}` : null)).filter(Boolean);
        expect(bad).toEqual([]);
      });
  });
});

// ============================================================================
describe('6. the integration test itself is wired to the guard (structure, no database)', () => {
  const src = read('__tests__/notice-scope-readiness.pg.test.js');
  const code = L.scanLiterals(src).literals.map((l) => l.text).join('\n');

  test('it contains no schema-replacing SQL of its own: every DROP/CREATE SCHEMA goes through the guard', () => {
    expect(/DROP\s+SCHEMA/i.test(code)).toBe(false);
    expect(/CREATE\s+SCHEMA/i.test(code)).toBe(false);
    expect(src).toContain('G.resetPublicSchema(pool, armed, FIXTURE_SQL)');
    expect(src).toContain('G.cleanupPublicSchema(pool, armed)');
  });

  test('beforeAll refuses on the URL first, then arms read-only, and only then mocks and loads the application', () => {
    const iParse = src.indexOf('G.parseTarget(URL_ENV, process.env)');
    const iPool = src.indexOf('new Pool(');
    const iArm = src.indexOf('await G.arm(q, target)');
    const iMock = src.indexOf("jest.doMock('../bootstrap/database'");
    const iReq = src.indexOf("require('../bootstrap/migrations')");
    expect(iParse).toBeGreaterThan(0);
    expect(iParse).toBeLessThan(iPool);
    expect(iPool).toBeLessThan(iArm);
    expect(iArm).toBeLessThan(iMock);
    expect(iMock).toBeLessThan(iReq);
  });

  test('the version warning is gone: the integration test asserts the exact version the guard enforced, and arming is the only way `armed` is set', () => {
    expect(src.includes('WARNING')).toBe(false);
    expect(src.includes('does NOT prove PostgreSQL 18 behaviour')).toBe(false);
    expect(src).toContain('expect(armed.versionNum).toBe(G.REQUIRED_SERVER_VERSION_NUM);');
    const assignments = src.match(/\barmed\s*=[^=]/g) || [];
    expect(assignments).toHaveLength(2);            // `let armed = null;` and `armed = await G.arm(q, target);`
    expect(src).toContain('armed = await G.arm(q, target);');
  });

  test('in the guard, arm() runs the version-only query and refuses a bad version before the identity or any catalog is read', () => {
    const guard = read('test-support/notice-scope-pg-guard.js');
    const arm = guard.slice(guard.indexOf('async function arm('), guard.indexOf('function assertArmed('));
    const iRead = arm.indexOf('await readVersion(query)');
    const iJudge = arm.indexOf('checkServerVersion(versionRow)');
    const iRefuse = arm.indexOf('throw new GuardRefusal(versionReasons)');
    const iSnap = arm.indexOf('takeSnapshot(query, versionRow)');
    const iArmed = arm.indexOf('ARMED.add(armed)');
    expect(iRead).toBeGreaterThan(0);
    expect(iRead).toBeLessThan(iJudge);
    expect(iJudge).toBeLessThan(iRefuse);
    expect(iRefuse).toBeLessThan(iSnap);
    expect(iSnap).toBeLessThan(iArmed);
    expect(arm.includes('readIdentity')).toBe(false);          // arm() itself never reads the identity; takeSnapshot() does, after stage A
    expect(arm.includes('SQL.')).toBe(false);                   // and arm() sends no other statement of its own
  });

  test('in the guard, takeSnapshot() (used by arm() and by every re-check) reads the version first, stops on a refusal, and only then reads the identity', () => {
    const guard = read('test-support/notice-scope-pg-guard.js');
    const snap = guard.slice(guard.indexOf('async function takeSnapshot('), guard.indexOf('// ── deciding (pure)'));
    const iVersion = snap.indexOf('await readVersion(query)');
    const iJudge = snap.indexOf('checkServerVersion(versionRow)');
    const iStop = snap.indexOf('if (versionReasons.length)');
    const iEarly = snap.indexOf('return { versionRow, versionReasons');
    const iIdentity = snap.indexOf('await readIdentity(query)');
    const iCatalog = snap.indexOf('SQL.publicSchema');
    expect(iVersion).toBeGreaterThan(0);
    expect(iVersion).toBeLessThan(iJudge);
    expect(iJudge).toBeLessThan(iStop);
    expect(iStop).toBeLessThan(iEarly);
    expect(iEarly).toBeLessThan(iIdentity);
    expect(iIdentity).toBeLessThan(iCatalog);
    // each stage has exactly one call site; the identity and the version are each read by one statement only
    expect(guard.split('await readIdentity(query)').length - 1).toBe(1);
    expect(guard.split('await readVersion(query)').length - 1).toBe(2);   // arm() and takeSnapshot()
    expect(guard.split('query(SQL.version)').length - 1).toBe(1);       // one statement per stage, each sent from one place only
    expect(guard.split('query(SQL.identity)').length - 1).toBe(1);
    expect(guard.includes('SQL.server')).toBe(false);                     // the combined statement is gone
  });

  test('in the guard, evaluate() reports only the version when it is refused, and every destructive transaction re-runs both stages before the DROP', () => {
    const guard = read('test-support/notice-scope-pg-guard.js');
    const evaluate = guard.slice(guard.indexOf('function evaluate('), guard.indexOf('// ── arming'));
    expect(evaluate.indexOf('if (snap.versionReasons.length) return')).toBeGreaterThan(0);
    expect(evaluate.indexOf('if (snap.versionReasons.length) return')).toBeLessThan(evaluate.indexOf('identityReasons(snap.identity, target)'));
    const recheck = guard.slice(guard.indexOf('async function recheck('), guard.indexOf('// DROP + CREATE the public schema'));
    expect(recheck).toContain('const snap = await takeSnapshot(query);');   // no pre-read version: stage A runs again on this connection
    const tx = guard.slice(guard.indexOf('async function replaceSchema('), guard.indexOf('// Start of every test'));
    const iBegin = tx.indexOf("await q('BEGIN');");
    const iRecheck = tx.indexOf('await recheck(q, armed);');
    const iDrop = tx.indexOf("await q('DROP SCHEMA public CASCADE');");
    expect(iBegin).toBeGreaterThan(0);
    expect(iBegin).toBeLessThan(iRecheck);
    expect(iRecheck).toBeLessThan(iDrop);
  });

  test('the suite is still opt-in and skipped without the database URL', () => {
    expect(src).toContain('const suite = URL_ENV ? describe : describe.skip;');
  });

  test('the fixture is synthetic: the production shape described in 4B.41 (ward 1 under Juja, ward 10 under Thika Town) and nothing else', () => {
    expect(src).toContain("INSERT INTO wards (id, constituency_id, name) VALUES (1, 8, 'Ngoliba'), (10, 7, 'Ngoliba'), (11, 7, 'Biashara'), (13, 9, 'Parklands')");
    expect(/postgres(ql)?:\/\/[^\s'"`]*@[^\s'"`]*render/i.test(src)).toBe(false);
  });

  test('no application file is imported by the support code', () => {
    ['pg-guard', 'fault-runner', 'sql-lint', 'fault-cases'].forEach((n) => {
      const text = read(`test-support/notice-scope-${n}.js`);
      expect(/require\('\.\.\/(bootstrap|routes|lib|server)/.test(text)).toBe(false);
    });
  });
});
