'use strict';

// ============================================================================
// Notice-scope readiness against a REAL PostgreSQL — Phase 4B.44 (group E + integration)
// ============================================================================
// OPT-IN AND DESTRUCTIVE. This file does nothing unless BOTH variables are set, e.g. (a fresh, EMPTY, local database):
//
//     NOTICE_SCOPE_TEST_DATABASE_URL=postgres://postgres:<password>@localhost:5432/nit_test_readiness
//     NOTICE_SCOPE_TEST_CONFIRM_DESTROY=destroy-all-data-in:nit_test_readiness
//     npx jest --runInBand notice-scope-readiness.pg
//
// It requires a PostgreSQL 18.6 server (see the list below) and drops and recreates the public schema of that database between
// tests. test-support/notice-scope-pg-guard.js decides,
// BEFORE anything is changed, whether that is allowed, and performs every schema replacement itself (this file contains no
// DROP SCHEMA / CREATE SCHEMA). The run is refused (and every test fails with the reason) unless ALL of these hold:
//   * the CONNECTED SERVER is exactly PostgreSQL 18.6 (server_version_num 180006 and a server_version that says 18.6), read from the
//     server itself by a version-only query (the two settings, no catalog) that is sent first and judged before the database
//     identity or any other catalog is read; 16, 17, another 18.x, 19 or an unreadable version is refused
//   * the database is named ^nit_test_[a-z0-9_]+$ (URL, and again as the server reports it)
//   * the host is loopback or a unix socket, named explicitly; Render and other hosted databases are refused
//   * NOTICE_SCOPE_TEST_CONFIRM_DESTROY equals "destroy-all-data-in:<that database name>"
//   * no other user schema, event trigger or publication exists in the database
//   * the public schema is EMPTY (first run), OR it is the schema a previous run of this file created: an ownership marker
//     bound to the database OID, the schema's OID and the marker table's OID and sealed with a SHA-256 (a table merely NAMED
//     like the marker is refused), AND every object in the schema is one this test can create; anything else is refused
//   * the same server-side checks run again, in the same order (version-only query first, then identity and catalogs), in the same
//     transaction, immediately before each DROP SCHEMA
// A refused run changes nothing. At the end the schema is left empty again. Production data is never used: every fixture below
// is synthetic (ids 1 and 10 mirror the production shape described in 4B.41: ward 1 'Ngoliba' under Juja, ward 10 'Ngoliba'
// under Thika Town, Kiambu). Never use production or staging credentials here.
//
// WHAT IT PROVES, on a real server
//   E  the installed trigger stops the REAL ensurePhase2Migrations() from assigning the founding ward to
//      PLATFORM / COUNTY / CONSTITUENCY notices (the whole reason for Phase 4B.44), while legacy and WARD
//      behaviour stay as Phase 4B.42 defined it
//   *  the gate really stops a PARTIAL / INVALID schema BEFORE the backfill, leaving every row untouched
//   *  the installer is atomic (a failure part-way leaves NOTHING behind) and serialised (advisory lock)
//   *  the catalog inspector classifies real catalog rows correctly for ~55 injected faults, and every injected fault is
//      proven to have run (a SQL error is a failure of the test, a no-op fault is a failure of the test)
// It also records, as tests, what the UNGUARDED Phase 2 backfill does to a partial schema (the hazard the gate prevents).
//   F  (Phase 4B.46 T2-1 / T2-2) the REAL GET /api/notices route, with its real SQL, shows each viewer ward exactly the notices whose
//      scope reaches it (PLATFORM, COUNTY, CONSTITUENCY, WARD, legacy), never an expired or an archived one, and keeps ward 1 and
//      ward 10 (both named Ngoliba) apart by id
//
// WHAT IT PROVES ABOUT THE VERSION
//   It runs only on PostgreSQL 18.6, so a green run is evidence about PostgreSQL 18.6 and about nothing else. PostgreSQL 18 formats
//   catalog expressions differently from earlier releases (the inspector judges behaviour, not text, precisely for that reason) and
//   adds NOT ENFORCED constraints (handled). Any other version is refused before anything is changed, not merely warned about.
// ============================================================================

const URL_ENV = process.env.NOTICE_SCOPE_TEST_DATABASE_URL;
const suite = URL_ENV ? describe : describe.skip;
if (typeof jest !== 'undefined' && typeof jest.setTimeout === 'function') jest.setTimeout(60000);

const R = require('../bootstrap/notice-scope-readiness');
const G = require('../test-support/notice-scope-pg-guard');
const { FAULTS } = require('../test-support/notice-scope-fault-cases');
const { FAULT_STATUS, runFaultCase, describeOutcome } = require('../test-support/notice-scope-fault-runner');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const attempt = async (fn) => { try { return { value: await fn() }; } catch (error) { return { error }; } };

suite('notice-scope readiness on a real PostgreSQL (disposable database only)', () => {
  let pool;
  let migrations;
  let startup;
  let wardCache;
  let spies;
  let isSuper = false;
  let serverVersion = '';
  let armed = null;  // set only by G.arm(), i.e. after EVERY safety check passed; nothing below may change the database before that
  let savedDatabaseUrl; // process.env.DATABASE_URL before this suite redirected it to the disposable database

  const q = (sql, params) => pool.query(sql, params);
  const one = async (sql, params) => (await q(sql, params)).rows[0];
  const state = async () => (await R.inspectNoticeScopeSchema(pool)).state;

  // ── schema fixtures (the safety decisions live in test-support/notice-scope-pg-guard.js) ──────────────────
  // The guard replaces the public schema, creates its ownership marker, then runs this synthetic fixture, all in ONE
  // transaction that starts with a fresh ownership re-check.
  const FIXTURE_SQL = `
      CREATE TABLE counties (id SERIAL PRIMARY KEY, name VARCHAR(100));
      CREATE TABLE constituencies (id SERIAL PRIMARY KEY, county_id INT REFERENCES counties(id), name VARCHAR(100));
      CREATE TABLE wards (id SERIAL PRIMARY KEY, constituency_id INT REFERENCES constituencies(id), name VARCHAR(100));
      INSERT INTO counties (id, name) VALUES (5, 'Kiambu'), (6, 'Nairobi');
      INSERT INTO constituencies (id, county_id, name) VALUES (7, 5, 'Thika Town'), (8, 5, 'Juja'), (9, 6, 'Westlands');
      INSERT INTO wards (id, constituency_id, name) VALUES (1, 8, 'Ngoliba'), (10, 7, 'Ngoliba'), (11, 7, 'Biashara'), (13, 9, 'Parklands');
      CREATE TABLE users (id SERIAL PRIMARY KEY, phone TEXT);
      CREATE TABLE votes (id SERIAL PRIMARY KEY, choice TEXT);
      CREATE TABLE forum_posts (id SERIAL PRIMARY KEY, body TEXT);
      CREATE TABLE candidates (id SERIAL PRIMARY KEY, name TEXT);
      CREATE TABLE notices (
        id SERIAL PRIMARY KEY, title VARCHAR(200) NOT NULL, content TEXT NOT NULL, category VARCHAR(20) DEFAULT 'general',
        priority VARCHAR(10) DEFAULT 'normal', created_by VARCHAR(100), created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(), expires_at TIMESTAMP, is_archived BOOLEAN DEFAULT false
      );
    `;

  async function resetSchema() {
    if (!armed) throw new Error('REFUSING to change the database: the safety checks have not passed');
    await G.resetPublicSchema(pool, armed, FIXTURE_SQL);
  }

  // The state verified read-only in production before this phase: notices.ward_id exists and NOTHING else of the
  // scope schema does. Four legacy notices carry the legacy ward 1.
  async function productionShape() {
    await resetSchema();
    for (const t of ['users', 'votes', 'notices', 'forum_posts', 'candidates']) {
      await q(`ALTER TABLE ${t} ADD COLUMN ward_id INT`);
      await q(`ALTER TABLE ${t} ADD CONSTRAINT ${t}_ward_id_fk FOREIGN KEY (ward_id) REFERENCES wards(id)`);
    }
    await q("INSERT INTO notices (title, content, ward_id) VALUES ('legacy A','a',1), ('legacy B','b',1), ('legacy C','c',1), ('legacy D','d',1)");
  }

  // Rows the Phase 2 backfill would act on, in every table
  async function addUnassignedRows() {
    await q("INSERT INTO users (phone) VALUES ('0700000001')");
    await q("INSERT INTO votes (choice) VALUES ('x')");
    await q("INSERT INTO forum_posts (body) VALUES ('post')");
    await q("INSERT INTO candidates (name) VALUES ('cand')");
  }

  // Scoped notices exactly as routes/notices.js stores them (ward_id NULL on the three ward-less levels)
  async function addScopedNotices() {
    await q(`INSERT INTO notices (title, content, scope_level, county_id, constituency_id, ward_id) VALUES
      ('platform', 'p', 'PLATFORM', NULL, NULL, NULL),
      ('county', 'c', 'COUNTY', 5, NULL, NULL),
      ('constituency', 'k', 'CONSTITUENCY', NULL, 7, NULL),
      ('ward-scoped', 'w', 'WARD', NULL, NULL, 10)`);
  }

  const noticeByTitle = async (title) => one('SELECT title, scope_level, county_id, constituency_id, ward_id FROM notices WHERE title = $1', [title]);

  beforeAll(async () => {
    // 1. refuse on the URL and the environment alone, before any connection is opened
    const target = G.parseTarget(URL_ENV, process.env);
    // the real pg driver, a real pool; bootstrap/database.js (which would read DATABASE_URL) is replaced by it
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: URL_ENV, max: 8 });
    // 2. every server-side check, read-only; throws GuardRefusal (and the suite fails, changing nothing) unless all pass
    armed = await G.arm(q, target);
    serverVersion = armed.version;
    isSuper = armed.isSuper;
    // Defence in depth: any module that bypassed the mock below and read DATABASE_URL would reach THIS database, never another.
    savedDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = URL_ENV;
    jest.doMock('../bootstrap/database', () => ({ pool, testDBConnection: async () => true }));
    jest.doMock('../lib/period-engine', () => ({ transitionPeriod: async () => {} }));
    jest.doMock('../routes/voting', () => ({ broadcastVoteUpdate: () => {} }));
    jest.doMock('../routes/community-reports', () => ({ ensureCommunityReportsTables: async () => {} }));
    wardCache = require('../lib/ward-cache');
    migrations = require('../bootstrap/migrations');
    startup = require('../bootstrap/startup');
  });

  afterAll(async () => {
    if (pool) {
      // clean up ONLY if the safety checks passed AND ownership still verifies; otherwise leave the database exactly as found
      if (armed) {
        try {
          await G.cleanupPublicSchema(pool, armed);
        } catch (e) {
          process.stderr.write(`      [notice-scope pg test] the schema was NOT cleaned up and was left as found: ${String(e.message).split('\n')[0]}\n`);
        }
      }
      await pool.end();
    }
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedDatabaseUrl;
    if (wardCache) wardCache.setFoundingWardId(null);
  });

  beforeEach(() => {
    spies = {
      log: jest.spyOn(console, 'log').mockImplementation(() => {}),
      warn: jest.spyOn(console, 'warn').mockImplementation(() => {}),
      error: jest.spyOn(console, 'error').mockImplementation(() => {}),
    };
  });
  afterEach(() => { spies.log.mockRestore(); spies.warn.mockRestore(); spies.error.mockRestore(); });

  const logged = (spy) => spy.mock.calls.map((c) => String(c[0]));

  test('the target is a disposable database (version recorded in the test output)', async () => {
    expect(typeof serverVersion).toBe('string');
    expect(/^\d+/.test(serverVersion)).toBe(true);
    expect(['fresh', 'owned']).toContain(armed.mode); // the safety checks passed on an empty schema or on one this test created
    // The guard refuses any other version before arming; this only restates that the server it armed is exactly PostgreSQL 18.6.
    expect(armed.versionNum).toBe(G.REQUIRED_SERVER_VERSION_NUM);
    expect(armed.version.startsWith(`${G.REQUIRED_SERVER_VERSION}`)).toBe(true);
    process.stdout.write(`      [real PostgreSQL ${serverVersion}; superuser=${isSuper}; safety checks passed on a ${armed.mode === 'fresh' ? 'empty' : 'previously created'} schema]\n`);
  });

  // ==========================================================================
  // E. The critical proof: the installed trigger protects the Phase 2 backfill
  // ==========================================================================
  describe('E. the installed trigger vs the REAL ensurePhase2Migrations()', () => {
    test('production shape -> real installer -> INSTALLED, and no existing row was touched', async () => {
      await productionShape();
      expect(await state()).toBe('NOT_INSTALLED');
      const before = (await q('SELECT * FROM notices ORDER BY id')).rows;
      await migrations.ensureNoticeScopeColumns();
      expect(await state()).toBe('INSTALLED');
      const after = (await q('SELECT id, title, content, ward_id FROM notices ORDER BY id')).rows;
      expect(after).toEqual(before.map((r) => ({ id: r.id, title: r.title, content: r.content, ward_id: r.ward_id })));
      const scoped = (await q('SELECT scope_level, county_id, constituency_id FROM notices')).rows;
      scoped.forEach((r) => expect(r).toEqual({ scope_level: null, county_id: null, constituency_id: null })); // all four stay LEGACY
    });

    test('CRITICAL: Phase 2 never assigns the founding ward to PLATFORM, COUNTY or CONSTITUENCY notices; legacy / WARD behaviour is as 4B.42 defined', async () => {
      await productionShape();
      await migrations.ensureNoticeScopeColumns();
      await addScopedNotices();
      await q("INSERT INTO notices (title, content) VALUES ('legacy without a ward', 'x')"); // scope_level NULL, ward_id NULL
      await addUnassignedRows();

      await migrations.ensurePhase2Migrations(); // the REAL, unchanged function

      expect(logged(spies.error).filter((l) => /ensurePhase2Migrations error/.test(l))).toEqual([]);
      expect(await noticeByTitle('platform')).toEqual({ title: 'platform', scope_level: 'PLATFORM', county_id: null, constituency_id: null, ward_id: null });
      expect(await noticeByTitle('county')).toEqual({ title: 'county', scope_level: 'COUNTY', county_id: 5, constituency_id: null, ward_id: null });
      expect(await noticeByTitle('constituency')).toEqual({ title: 'constituency', scope_level: 'CONSTITUENCY', county_id: null, constituency_id: 7, ward_id: null });
      // WARD notice keeps its ward
      expect((await noticeByTitle('ward-scoped')).ward_id).toBe(10);
      // a LEGACY notice with no ward is still stamped with the founding ward (10): existing behaviour
      expect(await noticeByTitle('legacy without a ward')).toEqual({ title: 'legacy without a ward', scope_level: null, county_id: null, constituency_id: null, ward_id: 10 });
      // the four legacy notices (ward 1) are untouched and still LEGACY
      const legacy = (await q("SELECT ward_id, scope_level FROM notices WHERE title LIKE 'legacy _' ORDER BY title")).rows;
      expect(legacy).toEqual([1, 1, 1, 1].map((w) => ({ ward_id: w, scope_level: null })));
      // Phase 2 ran to completion: the later tables were backfilled too (it was not aborted)
      for (const t of ['users', 'votes', 'forum_posts', 'candidates']) {
        expect((await one(`SELECT ward_id FROM ${t}`)).ward_id).toBe(10);
      }
      // and its log says exactly one notice (the legacy one) was backfilled, not four
      expect(logged(spies.log).some((l) => /backfilled 1 notices row\(s\)/.test(l))).toBe(true);
      expect(logged(spies.log).some((l) => /Phase 2 complete/.test(l))).toBe(true);
    });

    test('CRITICAL, on every start-up: scoped notices written after the first start survive the backfill of the next one', async () => {
      await productionShape();
      await migrations.ensureNoticeScopeColumns();
      await migrations.ensurePhase2Migrations();
      await addScopedNotices();
      for (let restart = 0; restart < 3; restart++) {
        await migrations.ensureNoticeScopeColumns();
        await migrations.ensurePhase2Migrations();
      }
      expect((await noticeByTitle('platform')).ward_id).toBe(null);
      expect((await noticeByTitle('county')).ward_id).toBe(null);
      expect((await noticeByTitle('constituency')).ward_id).toBe(null);
      expect(await state()).toBe('INSTALLED');
    });

    test('the trigger also holds for any other UPDATE that tries to give a ward-less scoped notice a ward; direct contradictory inserts are rejected by the CHECK', async () => {
      await productionShape();
      await migrations.ensureNoticeScopeColumns();
      await addScopedNotices();
      const res = await q("UPDATE notices SET ward_id = 11 WHERE title IN ('platform', 'county', 'constituency')");
      expect(res.rowCount).toBe(0); // BEFORE trigger returned NULL for each row: skipped, not counted
      expect((await noticeByTitle('platform')).ward_id).toBe(null);
      const bad = await attempt(() => q("INSERT INTO notices (title, content, scope_level, ward_id) VALUES ('bad', 'b', 'PLATFORM', 10)"));
      expect(bad.error.code).toBe('23514'); // check_violation
      const bad2 = await attempt(() => q("INSERT INTO notices (title, content, county_id) VALUES ('bad2', 'b', 5)")); // a county without a scope level
      expect(bad2.error.code).toBe('23514');
    });

    test('HAZARD (what the gate prevents): the unguarded Phase 2 on a columns-only schema stamps the founding ward onto scoped notices', async () => {
      await productionShape();
      await q('ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20), ADD COLUMN county_id INT, ADD COLUMN constituency_id INT');
      await q("INSERT INTO notices (title, content, scope_level) VALUES ('platform', 'p', 'PLATFORM')");
      expect(await state()).toBe('PARTIAL');
      await migrations.ensurePhase2Migrations(); // run directly, bypassing the gate
      expect((await noticeByTitle('platform')).ward_id).toBe(10); // silently corrupted: a PLATFORM notice now belongs to a ward
    });

    test('HAZARD (what the gate prevents): with the CHECK but no trigger the backfill fails part-way and skips forum_posts and candidates', async () => {
      await productionShape();
      await q('ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20), ADD COLUMN county_id INT, ADD COLUMN constituency_id INT');
      await q(`ALTER TABLE notices ADD CONSTRAINT notices_scope_check CHECK (COALESCE(
        (scope_level IS NULL AND county_id IS NULL AND constituency_id IS NULL)
        OR (scope_level = 'PLATFORM' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NULL)
        OR (scope_level = 'WARD' AND ward_id IS NOT NULL), false))`);
      await q("INSERT INTO notices (title, content, scope_level) VALUES ('platform', 'p', 'PLATFORM')");
      await addUnassignedRows();
      await migrations.ensurePhase2Migrations();
      expect(logged(spies.error).some((l) => /ensurePhase2Migrations error/.test(l))).toBe(true);
      expect((await one('SELECT ward_id FROM users')).ward_id).toBe(10);        // done before the failing table
      expect((await one('SELECT ward_id FROM forum_posts')).ward_id).toBe(null); // never reached
      expect((await one('SELECT ward_id FROM candidates')).ward_id).toBe(null);  // never reached
    });
  });

  // ==========================================================================
  // The gate through the real startServer(): PARTIAL / INVALID never reach the backfill
  // ==========================================================================
  describe('start-up: the gate with the real verifiers, the real installer and the real Phase 2', () => {
    let order;
    let listened;
    let intervalSpy;
    let sigterm;

    beforeEach(() => {
      order = [];
      listened = 0;
      sigterm = process.listeners('SIGTERM').slice();
      intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(() => ({ unref() {} }));
    });
    afterEach(() => {
      intervalSpy.mockRestore();
      process.removeAllListeners('SIGTERM');
      sigterm.forEach((l) => process.on('SIGTERM', l));
    });

    const note = (name) => async () => { order.push(name); };
    const startDeps = () => ({
      app: { listen: () => { listened++; order.push('listen'); return { close() {} }; } },
      PORT: 0,
      pool,
      testDBConnection: async () => true,
      transitionPeriod: async () => {},
      broadcastVoteUpdate: () => {},
      initDB: note('initDB'),
      ensureVotingPeriodsTable: note('ensureVotingPeriodsTable'),
      ensureActivePeriod: note('ensureActivePeriod'),
      ensureCandidatesTable: note('ensureCandidatesTable'),
      ensureGeographyTables: note('ensureGeographyTables'),
      seedKiambuHierarchy: note('seedKiambuHierarchy'),
      ensurePhase2Migrations: async () => { order.push('ensurePhase2Migrations'); return migrations.ensurePhase2Migrations(); }, // REAL
      ensureRBACFoundation: note('ensureRBACFoundation'),
      ensureSuperAdminBootstrap: note('ensureSuperAdminBootstrap'),
      ensureNoticesTable: async () => { order.push('ensureNoticesTable'); return migrations.ensureNoticesTable(); },               // REAL
      // verifyNoticeScopeBeforeBackfill / verifyNoticeScopeReady: the defaults, i.e. the real ones
    });

    test('production shape: starts, installs the scope schema, and the Phase 2 backfill that ran in that start spared nothing it should not touch', async () => {
      await productionShape();
      await addUnassignedRows();
      await startup.startServer(startDeps());
      expect(listened).toBe(1);
      expect(await state()).toBe('INSTALLED');
      expect((await one('SELECT ward_id FROM users')).ward_id).toBe(10);
      const legacy = (await q("SELECT ward_id, scope_level FROM notices WHERE title LIKE 'legacy _'")).rows;
      expect(legacy).toHaveLength(4);
      legacy.forEach((r) => expect(r).toEqual({ ward_id: 1, scope_level: null }));
      // a second start (a restart) with scoped notices present keeps them ward-less
      await addScopedNotices();
      order = [];
      await startup.startServer(startDeps());
      expect(listened).toBe(2);
      expect((await noticeByTitle('platform')).ward_id).toBe(null);
      expect((await noticeByTitle('county')).ward_id).toBe(null);
      expect((await noticeByTitle('constituency')).ward_id).toBe(null);
    });

    test('a brand-new database (notices table absent) passes the gate', async () => {
      await resetSchema();
      await q('DROP TABLE notices');
      const g = await R.verifyNoticeScopeBeforeBackfill(pool);
      expect(g.state).toBe('NOT_INSTALLED');
      expect(g.tableExists).toBe(false);
    });

    const PARTIAL_SHAPES = [
      ['columns only', async () => {
        await q('ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20), ADD COLUMN county_id INT, ADD COLUMN constituency_id INT');
      }],
      ['columns + foreign keys + CHECK, no trigger or indexes', async () => {
        await q('ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20), ADD COLUMN county_id INT, ADD COLUMN constituency_id INT');
        await q('ALTER TABLE notices ADD CONSTRAINT notices_county_id_fk FOREIGN KEY (county_id) REFERENCES counties(id)');
        await q('ALTER TABLE notices ADD CONSTRAINT notices_constituency_id_fk FOREIGN KEY (constituency_id) REFERENCES constituencies(id)');
      }],
      ['fully installed except the trigger', async () => {
        await migrations.ensureNoticeScopeColumns();
        await q('DROP TRIGGER notices_keep_scoped_ward_null ON notices');
      }],
    ];

    test.each(PARTIAL_SHAPES)('PARTIAL (%s): start-up stops before the backfill, nothing is written, the server never listens', async (label, build) => {
      await productionShape();
      await build();
      await addUnassignedRows();
      await q("INSERT INTO notices (title, content, scope_level) VALUES ('platform', 'p', 'PLATFORM')");
      const snapshot = JSON.stringify([(await q('SELECT * FROM notices ORDER BY id')).rows, (await q('SELECT * FROM users ORDER BY id')).rows]);
      const r = await attempt(() => startup.startServer(startDeps()));
      expect(r.error instanceof R.NoticeScopeNotReadyError).toBe(true);
      expect(r.error.state).toBe('PARTIAL');
      expect(order).not.toContain('ensurePhase2Migrations');
      expect(order).not.toContain('listen');
      expect(listened).toBe(0);
      // not one row changed, and the schema was not repaired
      expect(JSON.stringify([(await q('SELECT * FROM notices ORDER BY id')).rows, (await q('SELECT * FROM users ORDER BY id')).rows])).toBe(snapshot);
      expect(await state()).toBe('PARTIAL');
      expect((await noticeByTitle('platform')).ward_id).toBe(null);
      expect((await one('SELECT ward_id FROM users')).ward_id).toBe(null);
    });

    test('INVALID (trigger disabled): start-up stops before the backfill and the platform notice keeps no ward', async () => {
      await productionShape();
      await migrations.ensureNoticeScopeColumns();
      await q("INSERT INTO notices (title, content, scope_level) VALUES ('platform', 'p', 'PLATFORM')");
      await q('ALTER TABLE notices DISABLE TRIGGER notices_keep_scoped_ward_null');
      await addUnassignedRows();
      const r = await attempt(() => startup.startServer(startDeps()));
      expect(r.error instanceof R.NoticeScopeNotReadyError).toBe(true);
      expect(r.error.state).toBe('INVALID');
      expect(order).not.toContain('ensurePhase2Migrations');
      expect(listened).toBe(0);
      expect((await noticeByTitle('platform')).ward_id).toBe(null);
      expect((await one('SELECT ward_id FROM users')).ward_id).toBe(null);
      expect(await state()).toBe('INVALID'); // still disabled: nothing repaired it
    });

    test('INVALID (CHECK that lets a NULL level carry a county): stops; the error names the CHECK', async () => {
      await productionShape();
      await migrations.ensureNoticeScopeColumns();
      await q('ALTER TABLE notices DROP CONSTRAINT notices_scope_check');
      await q(`ALTER TABLE notices ADD CONSTRAINT notices_scope_check CHECK (
        (scope_level IS NULL AND county_id IS NULL AND constituency_id IS NULL)
        OR (scope_level = 'PLATFORM' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NULL)
        OR (scope_level = 'COUNTY' AND county_id IS NOT NULL AND constituency_id IS NULL AND ward_id IS NULL)
        OR (scope_level = 'CONSTITUENCY' AND county_id IS NULL AND constituency_id IS NOT NULL AND ward_id IS NULL)
        OR (scope_level = 'WARD' AND county_id IS NULL AND constituency_id IS NULL AND ward_id IS NOT NULL))`);
      const r = await attempt(() => startup.startServer(startDeps()));
      expect(r.error instanceof R.NoticeScopeNotReadyError).toBe(true);
      expect(r.error.message).toContain('check:notices_scope_check');
      expect(listened).toBe(0);
    });

    test('startServerOrExit on a PARTIAL database: logs, exits 1, does not listen', async () => {
      await productionShape();
      await q('ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20), ADD COLUMN county_id INT, ADD COLUMN constituency_id INT');
      const exits = [];
      const lines = [];
      const r = await attempt(() => startup.startServerOrExit(startDeps(), { exit: (c) => exits.push(c), logger: { error: (...a) => lines.push(a.join(' ')) } }));
      expect(r.error).toBe(undefined);
      expect(exits).toEqual([1]);
      expect(listened).toBe(0);
      expect(lines.join('\n')).toMatch(/Startup aborted/);
      expect(lines.join('\n')).toContain('PARTIAL');
    });
  });

  // ==========================================================================
  // ensureNoticesTable() with the real installer
  // ==========================================================================
  describe('ensureNoticesTable() on a real database', () => {
    test('PARTIAL schema: rejects with NOTICE_SCOPE_NOT_READY (not swallowed) and repairs nothing', async () => {
      await productionShape();
      await q('ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20), ADD COLUMN county_id INT, ADD COLUMN constituency_id INT');
      const r = await attempt(() => migrations.ensureNoticesTable());
      expect(r.error instanceof R.NoticeScopeNotReadyError).toBe(true);
      expect(r.error.code).toBe('NOTICE_SCOPE_NOT_READY');
      expect(await state()).toBe('PARTIAL');
    });

    test('production shape: installs and verifies the scope schema', async () => {
      await productionShape();
      const r = await attempt(() => migrations.ensureNoticesTable());
      expect(r.error).toBe(undefined);
      const v = await R.verifyNoticeScopeReady(pool);
      expect(v.state).toBe('INSTALLED');
    });
  });

  // ==========================================================================
  // C on a real server: atomic and serialised
  // ==========================================================================
  describe('C. the installer on a real server', () => {
    test('atomic: a failure part-way (the geography table is missing) leaves NOTHING behind, rethrows the original error, and leaks no client', async () => {
      await productionShape();
      await q('DROP TABLE wards, constituencies CASCADE'); // the FK on constituencies(id) cannot be created
      const r = await attempt(() => migrations.ensureNoticeScopeColumns());
      expect(r.error instanceof R.NoticeScopeNotReadyError).toBe(false);
      expect(r.error.code).toBe('42P01'); // undefined_table: the ORIGINAL pg error, unwrapped
      expect(String(r.error.message)).toMatch(/constituencies/);
      // the three ADD COLUMNs that ran BEFORE the failing statement were rolled back with it
      const cols = (await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'notices' AND column_name IN ('scope_level', 'county_id', 'constituency_id')")).rows;
      expect(cols).toEqual([]);
      expect(await one("SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'notices_keep_scoped_ward_null'")).toEqual({ n: 0 });
      expect(await state()).toBe('NOT_INSTALLED');
      expect(pool.idleCount).toBe(pool.totalCount); // every client is back in the pool
    });

    test('atomic: after the failure is fixed, the next start installs cleanly', async () => {
      await productionShape();
      await q('ALTER TABLE constituencies RENAME TO constituencies_gone');
      let first;
      try {
        first = await attempt(() => migrations.ensureNoticeScopeColumns());
      } finally {
        await q('ALTER TABLE constituencies_gone RENAME TO constituencies'); // always restored, even if the attempt threw
      }
      expect(first.error.code).toBe('42P01');
      const second = await attempt(() => migrations.ensureNoticeScopeColumns());
      expect(second.error).toBe(undefined);
      expect(await state()).toBe('INSTALLED');
    });

    test('PARTIAL / INVALID are never repaired by the installer (schema byte-for-byte as found)', async () => {
      await productionShape();
      await q('ALTER TABLE notices ADD COLUMN scope_level VARCHAR(20)');
      const dump = async () => JSON.stringify((await q("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'notices' ORDER BY column_name")).rows);
      const before = await dump();
      const r = await attempt(() => migrations.ensureNoticeScopeColumns());
      expect(r.error instanceof R.NoticeScopeNotReadyError).toBe(true);
      expect(r.error.state).toBe('PARTIAL');
      expect(await dump()).toBe(before);
    });

    test('serialised: while another session holds the install advisory lock the installer waits, then installs once the lock is released', async () => {
      await productionShape();
      const holder = await pool.connect();
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, $2)', [R.NOTICE_SCOPE_INSTALL_LOCK.key1, R.NOTICE_SCOPE_INSTALL_LOCK.key2]);
      let finished = false;
      const p = migrations.ensureNoticeScopeColumns().then(() => { finished = true; }, (e) => { finished = e; });
      await sleep(500);
      expect(finished).toBe(false);                 // waiting on the lock
      expect(await state()).toBe('NOT_INSTALLED');  // and has changed nothing yet
      await holder.query('COMMIT');
      holder.release();
      await p;
      expect(finished).toBe(true);
      expect(await state()).toBe('INSTALLED');
    });

    test('two instances starting together: both succeed, the schema is installed once and verifies', async () => {
      await productionShape();
      const results = await Promise.all([0, 1, 2].map(() => attempt(() => migrations.ensureNoticeScopeColumns())));
      results.forEach((r) => expect(r.error).toBe(undefined));
      expect(await state()).toBe('INSTALLED');
      expect(await one("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'notices_keep_scoped_ward_null' AND NOT tgisinternal")).toEqual({ n: 1 });
      expect(pool.idleCount).toBe(pool.totalCount);
    });
  });

  // ==========================================================================
  // A / D against the real catalog: ~55 injected faults
  // ==========================================================================
  describe('A/D. the inspector against real catalog rows', () => {
    // The fault cases ([label, sql, expected state, needs superuser]) live in test-support/notice-scope-fault-cases.js so that
    // every statement can be linted without a database. They are unchanged.

    let templateReady = false;
    async function withFault(sql, fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(sql);
        return await fn(c);
      } finally {
        try { await c.query('ROLLBACK'); } catch (_) { /* connection gone */ }
        c.release();
      }
    }

    beforeAll(async () => {
      await productionShape();
      await migrations.ensureNoticeScopeColumns();
      await q('DELETE FROM notices'); // an empty table, so faults such as SET NOT NULL are not refused by existing rows
      templateReady = true;
    });

    test('the schema built by the real installer is INSTALLED (the installer and the inspector agree on a real server)', async () => {
      expect(templateReady).toBe(true);
      const r = await R.inspectNoticeScopeSchema(pool);
      expect(r.invalid).toEqual([]);
      expect(r.state).toBe('INSTALLED');
    });

    test('injected faults are classified as expected (each runs in a transaction that is rolled back)', async () => {
      const outcomes = [];
      const skipped = [];
      for (const f of FAULTS) {
        const needsSuper = f[3];
        if (needsSuper && !isSuper) { skipped.push(f[0]); continue; }
        outcomes.push(await runFaultCase(pool, f, { inspectState: async (c) => (await R.inspectNoticeScopeSchema(c)).state }));
      }
      const by = (status) => outcomes.filter((o) => o.status === status).map(describeOutcome);
      // 1. every fault statement really ran: a SQL error (a syntax error above all) is a defect of the test, never a successful fault
      expect(by(FAULT_STATUS.FAULT_SQL_FAILED)).toEqual([]);
      // 2. every fault really changed the catalog (the control changed nothing)
      expect(by(FAULT_STATUS.NO_EFFECT)).toEqual([]);
      expect(by(FAULT_STATUS.INSPECT_FAILED)).toEqual([]);
      // 3. the inspector classified every applied fault as expected (the expected states are never adjusted)
      expect(by(FAULT_STATUS.MISCLASSIFIED)).toEqual([]);
      expect(outcomes.filter((o) => o.status === FAULT_STATUS.OK)).toHaveLength(outcomes.length);
      expect(outcomes.length + skipped.length).toBe(FAULTS.length); // none silently dropped; only superuser cases may be skipped
      if (skipped.length) process.stdout.write(`      [skipped, superuser required: ${skipped.join('; ')}]\n`);
      expect(await state()).toBe('INSTALLED'); // every fault was rolled back
    });

    test('harness self-check on the real server: a malformed fault is reported as FAULT_SQL_FAILED with its SQLSTATE, never as a classification', async () => {
      const bad = await runFaultCase(pool, ['malformed on purpose (statement cut short)', 'ALTER TABLE notices DROP CONSTRAINT', 'PARTIAL'], { inspectState: async (c) => (await R.inspectNoticeScopeSchema(c)).state });
      expect(bad.status).toBe(FAULT_STATUS.FAULT_SQL_FAILED);
      expect(bad.detail).toContain('42601'); // syntax_error
      const noop = await runFaultCase(pool, ['no-op on purpose', 'SELECT 2', 'INSTALLED'], { inspectState: async (c) => (await R.inspectNoticeScopeSchema(c)).state });
      expect(noop.status).toBe(FAULT_STATUS.NO_EFFECT);
      expect(await state()).toBe('INSTALLED');
    });

    test('the verifier names the failed object for a real fault, and the gate refuses it', async () => {
      const err = await withFault('ALTER TABLE notices DISABLE TRIGGER notices_keep_scoped_ward_null', async (c) => (await attempt(() => R.verifyNoticeScopeBeforeBackfill(c))).error);
      expect(err instanceof R.NoticeScopeNotReadyError).toBe(true);
      expect(err.state).toBe('INVALID');
      expect(err.message).toContain('trigger:notices_keep_scoped_ward_null');
      expect(err.message).toContain('DISABLED');
    });

    test('with ward-less scoped rows present, a real PARTIAL report carries the read-only counts', async () => {
      await addScopedNotices();
      await q("INSERT INTO notices (title, content, scope_level, ward_id) SELECT 'x', 'x', NULL, 10"); // a legacy row, not counted
      const err = await withFault('DROP TRIGGER notices_keep_scoped_ward_null ON notices', async (c) => (await attempt(() => R.verifyNoticeScopeBeforeBackfill(c))).error);
      expect(err.diagnostics).toEqual({ scopedWardlessRows: 3, scopedRowsWithWard: 0 });
      await q("DELETE FROM notices WHERE scope_level IS NOT NULL OR title = 'x'");
    });
  });

  // ==========================================================================
  // F. The public notice feed on a real server (Phase 4B.46 T2-1 and T2-2)
  // ==========================================================================
  // The REAL router (routes/notices.js, GET /api/notices) is mounted on a test-only Express app and queried with supertest. Its
  // REAL statement (the expiry and archive filters plus publicScopeClause / UNLOCATED_VIEWER_CLAUSE of lib/notice-scope.js) runs on
  // the disposable PostgreSQL through the same pool as every other test in this file: the route's `pool` is the one the mock above
  // supplies. Only the session middleware of server.js is replaced, by a test-only middleware that sets req.wardId from the
  // x-test-ward-id header, as __tests__/notice-scope.test.js does. No application code and no schema is changed; the fixture rows
  // are synthetic, and the label of each notice is its title.
  //   T2-1  which notices each viewer ward sees, including a viewer with no ward and an unknown ward; expired and archived
  //         notices are never shown
  //   T2-2  ward 10 and ward 1 are both named Ngoliba: a ward is told apart by its id (and the constituency above it), never by its name
  // The route also queries ad_requests, which this fixture does not have; the route treats that as non-fatal (it logs and returns no
  // ads). The ad half of the route is outside what is tested here.
  describe('F. the public notice feed on a real server (T2-1 viewer-ward visibility, T2-2 ward 10 vs ward 1)', () => {
    const FUTURE = '2099-12-31 23:59:59'; // a live notice that does carry an expiry: expiry removes only what has passed
    const PAST = '2000-01-01 00:00:00';

    // [label, scope fields]. P = PLATFORM, C = COUNTY (county id), K = CONSTITUENCY (constituency id), W = WARD (ward id),
    // L = legacy (no scope level; the number is its ward id, and L0 has no ward at all).
    const FEED_LIVE = [
      ['P-all', { level: 'PLATFORM', expires: FUTURE }],
      ['C5', { level: 'COUNTY', county: 5 }],
      ['C6', { level: 'COUNTY', county: 6 }],
      ['K7', { level: 'CONSTITUENCY', constituency: 7, expires: FUTURE }],
      ['K8', { level: 'CONSTITUENCY', constituency: 8 }],
      ['K9', { level: 'CONSTITUENCY', constituency: 9 }],
      ['W1', { level: 'WARD', ward: 1, expires: FUTURE }],
      ['W10', { level: 'WARD', ward: 10 }],
      ['W11', { level: 'WARD', ward: 11 }],
      ['W13', { level: 'WARD', ward: 13 }],
      ['L1', { ward: 1 }],
      ['L10', { ward: 10 }],
      ['L0', {}],
    ];

    // For one notice of every kind a viewer can match, an expired twin and an archived twin: the SAME scope fields as the live
    // notice, so the only thing that can keep a twin out of a feed is the expiry or the archive filter, never its scope.
    const EXCLUDED_BASES = ['P-all', 'C5', 'K7', 'W10', 'L10', 'L0'];
    const FEED_EXCLUDED = EXCLUDED_BASES.flatMap((base) => {
      const spec = FEED_LIVE.find((row) => row[0] === base)[1];
      return [[`${base}-expired`, { ...spec, expires: PAST }], [`${base}-archived`, { ...spec, archived: true }]];
    });

    // [viewer, value of x-test-ward-id, the labels that viewer must see, exactly]
    const VIEWERS = [
      ['ward 10 (Ngoliba, Thika Town, Kiambu)', 10, ['P-all', 'C5', 'K7', 'W10', 'L10']],
      ['ward 1 (Ngoliba, Juja, Kiambu)', 1, ['P-all', 'C5', 'K8', 'W1', 'L1']],
      ['ward 11 (Biashara, Thika Town, Kiambu)', 11, ['P-all', 'C5', 'K7', 'W11']],
      ['ward 13 (Parklands, Westlands, Nairobi)', 13, ['P-all', 'C6', 'K9', 'W13']],
      ['a viewer with no ward assigned', 'none', ['P-all', 'L1', 'L10', 'L0']],
      ['an unknown ward 999', 999, ['P-all']],
    ];

    let request;
    let app;

    const addFeedNotice = (title, s) => q(
      'INSERT INTO notices (title, content, scope_level, county_id, constituency_id, ward_id, expires_at, is_archived) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [title, `${title}: synthetic feed notice`, s.level || null, s.county || null, s.constituency || null, s.ward || null, s.expires || null, s.archived === true]
    );

    // what the viewer's browser would be shown: the titles (= labels) of GET /api/notices, sorted
    const feedFor = async (ward) => {
      const res = await request(app).get('/api/notices').set('x-test-ward-id', String(ward));
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      return res.body.notices.map((n) => n.title).sort();
    };

    beforeAll(async () => {
      if (!armed) throw new Error('REFUSING to build the feed fixture: the safety checks have not passed');
      // the route is loaded only now, after the mock of bootstrap/database above; it must be holding THIS pool
      expect(require('../bootstrap/database').pool).toBe(pool);

      await productionShape();
      await migrations.ensureNoticeScopeColumns(); // the REAL installer: scope columns, CHECK, trigger and foreign keys
      await q('DELETE FROM notices');              // the four legacy notices of the production shape are not part of this fixture
      for (const [label, spec] of [...FEED_LIVE, ...FEED_EXCLUDED]) await addFeedNotice(label, spec);

      request = require('supertest');
      const express = require('express');
      app = express();
      // stands in for the session middleware of server.js, which sets req.wardId from users.ward_id; a missing header fails closed
      app.use((req, res, next) => {
        const h = req.get('x-test-ward-id');
        if (h === undefined) return res.status(500).json({ harnessError: 'x-test-ward-id header is required' });
        req.wardId = h === 'none' ? null : parseInt(h, 10);
        return next();
      });
      app.use(require('../routes/notices'));
    });

    test('the fixture is what the expectations assume: every notice stored, six expired and six archived twins, the scope CHECK accepted every row', async () => {
      expect(await one('SELECT count(*)::int AS n FROM notices')).toEqual({ n: FEED_LIVE.length + FEED_EXCLUDED.length });
      expect(await one('SELECT count(*)::int AS n FROM notices WHERE is_archived')).toEqual({ n: EXCLUDED_BASES.length });
      expect(await one('SELECT count(*)::int AS n FROM notices WHERE expires_at < NOW()')).toEqual({ n: EXCLUDED_BASES.length });
      expect(await state()).toBe('INSTALLED');
    });

    // ── T2-1 ──────────────────────────────────────────────────────────────────
    test.each(VIEWERS)('T2-1: %s sees exactly the notices whose scope reaches it, and nothing else', async (viewer, ward, expected) => {
      expect(await feedFor(ward)).toEqual([...expected].sort());
    });

    test('T2-1: expired and archived notices are never shown, to any viewer, at any scope', async () => {
      for (const [viewer, ward] of VIEWERS) {
        const hidden = (await feedFor(ward)).filter((t) => /-(expired|archived)$/.test(t));
        expect({ viewer, hidden }).toEqual({ viewer, hidden: [] });
      }
    });

    // ── T2-2 ──────────────────────────────────────────────────────────────────
    test('T2-2: ward 1 and ward 10 share the name Ngoliba; only their ids and constituencies (Juja, Thika Town) tell them apart, within one county', async () => {
      const byName = (await q("SELECT id, constituency_id, name FROM wards WHERE name = 'Ngoliba' ORDER BY id")).rows;
      expect(byName).toEqual([{ id: 1, constituency_id: 8, name: 'Ngoliba' }, { id: 10, constituency_id: 7, name: 'Ngoliba' }]);
      const counties = (await q('SELECT wards.id, constituencies.county_id FROM wards JOIN constituencies ON constituencies.id = wards.constituency_id WHERE wards.id IN (1, 10) ORDER BY wards.id')).rows;
      expect(counties).toEqual([{ id: 1, county_id: 5 }, { id: 10, county_id: 5 }]);
    });

    test('T2-2: ward 1 does not see ward 10 notices (W10, L10, K7), and ward 10 does not see ward 1 notices (W1, L1, K8); each sees its own', async () => {
      const ward1 = await feedFor(1);
      const ward10 = await feedFor(10);
      expect(ward1).toEqual(expect.arrayContaining(['W1', 'L1', 'K8']));
      expect(ward10).toEqual(expect.arrayContaining(['W10', 'L10', 'K7']));
      for (const label of ['W10', 'L10', 'K7']) expect({ label, shownToWard1: ward1.includes(label) }).toEqual({ label, shownToWard1: false });
      for (const label of ['W1', 'L1', 'K8']) expect({ label, shownToWard10: ward10.includes(label) }).toEqual({ label, shownToWard10: false });
    });

    test('T2-2: what ward 1 and ward 10 both see is exactly the county notice of Kiambu (C5) and the platform notice (P-all)', async () => {
      const ward1 = await feedFor(1);
      const ward10 = await feedFor(10);
      expect(ward1).toEqual(expect.arrayContaining(['C5', 'P-all']));
      expect(ward10).toEqual(expect.arrayContaining(['C5', 'P-all']));
      expect(ward1.filter((t) => ward10.includes(t))).toEqual(['C5', 'P-all']);
    });
  });
});
