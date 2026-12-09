import { describe, expect, it } from 'vitest';
import { parseAcsId } from '../src/acs/identity.ts';
import type { HostMapping } from '../src/config.ts';
import { statementTimeoutMs, type PgClient } from '../src/db/pg.ts';
import { ReplayLedger } from '../src/migrate/state.ts';
import { ledgerTargetGuid, migrateWriteback, writebackExitCode } from '../src/migrate/writeback.ts';

const OLD = '11111111-1111-1111-1111-111111111111';
const NEW = '22222222-2222-2222-2222-222222222222';
const acs = (res: string, u: string) => `8:acs:${res}_${u}`;

const host: HostMapping = {
  usersTable: 'Users',
  usersIdColumn: 'id',
  usersAcsIdColumn: 'acsId',
  usersSystemColumn: 'isSystem',
  threadsTable: 'Threads',
  threadsIdColumn: 'id',
  threadsExternalIdColumn: 'externalId',
  participantsTable: 'Participants',
  participantsThreadColumn: 'threadId',
  participantsUserColumn: 'userId',
};

/** Just enough Postgres to run writeback's statement shapes against arrays. */
function fakeDb(tables: Record<string, Record<string, string | null>[]>) {
  const statements: string[] = [];
  const db = {
    statements,
    query: async (sql: string, params?: unknown[]) => {
      statements.push(sql.trim().split(/\s+/)[0]!);
      if (!params) return { rows: [], rowCount: 0 };
      const table = /(?:FROM|JOIN|UPDATE) "(Users|Threads)"/.exec(sql)![1]!;
      const rows = tables[table]!;

      // Stale identities: on another resource, and not in the ledger by user id or old ACS id.
      if (sql.includes('lower(substr(')) {
        const [guid, userIds, oldAcsIds] = params as [string, string[], string[]];
        const hit = rows.filter((r) => {
          const res = parseAcsId(r.acsId)?.resourceGuid;
          return !!res && res !== guid && !userIds.includes(r.id!) && !oldAcsIds.includes(r.acsId!);
        });
        if (sql.startsWith('SELECT')) return { rows: hit.map((r) => ({ id: r.id })), rowCount: hit.length };
        for (const r of hit) r.acsId = null;
        return { rows: [], rowCount: hit.length };
      }

      const [keys, vals] = params as [string[], string[]];
      if (sql.startsWith('SELECT')) {
        // SELECT ... t."<val>"::text AS cur ... ON t."<key>"::text = m.k UNION ALL ... ON <val> = m.n
        const valCol = /t\."(\w+)"::text AS cur/.exec(sql)![1]!;
        const keyCol = /ON t\."(\w+)"::text = m\.k/.exec(sql)![1]!;
        const out = [];
        for (const [i, k] of keys.entries()) {
          for (const r of rows) {
            if (r[keyCol] === k || r[valCol] === vals[i]) out.push({ k, n: vals[i], cur: r[valCol] });
          }
        }
        return { rows: out, rowCount: out.length };
      }
      // UPDATE t SET <val> = m.n ... WHERE t.<key> = m.k
      const [setCol, whereCol] = [...sql.matchAll(/"(\w+)" = m\.n|t\."(\w+)"::text = m\.k/g)].map((m) => m[1] ?? m[2]);
      let n = 0;
      for (const [i, k] of keys.entries()) {
        for (const r of rows) {
          if (r[whereCol!] !== k) continue;
          r[setCol!] = vals[i]!;
          n++;
        }
      }
      return { rows: [], rowCount: n };
    },
  };
  return db as unknown as PgClient & { statements: string[] };
}

function ledger() {
  const l = ReplayLedger.ephemeral();
  l.recordIdentity('u-1', acs(NEW, 'a'));
  l.recordIdentity('u-2', acs(NEW, 'b'));
  l.recordIdentity(acs(OLD, 'legacy'), acs(NEW, 'c')); // keyed by old ACS id: no user id in source
  l.recordIdentity('u-missing', acs(NEW, 'd'));
  l.recordThread('19:old1', { target: '19:new1', messages: 3, done: true });
  l.recordThread('19:old2', { target: '19:new2', messages: 1, done: false });
  l.recordThread('19:orphan', { target: '19:new3', messages: 1, done: true });
  return l;
}

function tables() {
  return {
    Users: [
      { id: 'u-1', acsId: acs(OLD, 'x') },
      { id: 'u-2', acsId: acs(NEW, 'already-live') }, // a real identity on the target
      { id: 'u-3', acsId: acs(OLD, 'legacy') },
      { id: 'u-4', acsId: acs(OLD, 'no-threads') }, // nothing replayed for them: stale
      { id: 'u-5', acsId: null },
    ],
    Threads: [
      { id: 't-1', externalId: '19:old1' },
      { id: 't-2', externalId: '19:old2' },
    ],
  };
}

describe('migrate writeback', () => {
  it('dry run classifies everything and writes nothing', async () => {
    const t = tables();
    const db = fakeDb(t);
    const r = await migrateWriteback({ db, host, ledger: ledger(), commit: false });

    expect(r.targetResourceGuid).toBe(NEW);
    expect(r.users).toMatchObject({ inLedger: 4, updated: 2, alreadyDone: 0, unmatched: ['u-missing'], conflicts: ['u-2'] });
    expect(r.threads).toMatchObject({ inLedger: 2, updated: 1, unmatched: ['19:orphan'], unfinished: ['19:old2'] });
    expect(db.statements).not.toContain('UPDATE');
    expect(db.statements).not.toContain('BEGIN');
    expect(t.Users[0]!.acsId).toBe(acs(OLD, 'x'));
    expect(writebackExitCode(r)).toBe(1);
  });

  it('commit updates only clean rows, in one transaction, and never clobbers a live identity', async () => {
    const t = tables();
    const db = fakeDb(t);
    await migrateWriteback({ db, host, ledger: ledger(), commit: true });

    expect(db.statements[0]).toBe('BEGIN');
    expect(db.statements.at(-1)).toBe('COMMIT');
    expect(t.Users).toEqual([
      { id: 'u-1', acsId: acs(NEW, 'a') },
      { id: 'u-2', acsId: acs(NEW, 'already-live') },
      { id: 'u-3', acsId: acs(NEW, 'c') },
      { id: 'u-4', acsId: acs(OLD, 'no-threads') }, // reported, not cleared without --clear-stale
      { id: 'u-5', acsId: null },
    ]);
    expect(t.Threads).toEqual([
      { id: 't-1', externalId: '19:new1' },
      { id: 't-2', externalId: '19:old2' }, // unfinished replay: not pointed at
    ]);
  });

  it('a second commit reads as already done, not as rows that vanished', async () => {
    const t = tables();
    const l = ledger();
    await migrateWriteback({ db: fakeDb(t), host, ledger: l, commit: true });
    const again = await migrateWriteback({ db: fakeDb(t), host, ledger: l, commit: false });

    expect(again.users).toMatchObject({ updated: 0, alreadyDone: 2 });
    expect(again.threads).toMatchObject({ updated: 0, alreadyDone: 1, unmatched: ['19:orphan'] });
  });

  it('reports users left on another resource, and clears them only with clearStale and commit', async () => {
    const t = tables();
    const dry = await migrateWriteback({ db: fakeDb(t), host, ledger: ledger(), commit: false, clearStale: true });
    expect(dry.users).toMatchObject({ stale: ['u-4'], staleCleared: 0 });
    expect(t.Users[3]!.acsId).toBe(acs(OLD, 'no-threads'));

    const done = await migrateWriteback({ db: fakeDb(t), host, ledger: ledger(), commit: true, clearStale: true });
    expect(done.users).toMatchObject({ stale: ['u-4'], staleCleared: 1 });
    expect(t.Users[3]!.acsId).toBeNull();
    expect(t.Users[0]!.acsId).toBe(acs(NEW, 'a'));

    const again = await migrateWriteback({ db: fakeDb(t), host, ledger: ledger(), commit: false });
    expect(again.users.stale).toEqual([]);
  });

  it('a stale identity alone fails the exit code until it is cleared', async () => {
    const l = ReplayLedger.ephemeral();
    l.recordIdentity('u-1', acs(NEW, 'a'));
    const t = { Users: [{ id: 'u-1', acsId: acs(OLD, 'x') }, { id: 'u-4', acsId: acs(OLD, 'y') }], Threads: [] };
    expect(writebackExitCode(await migrateWriteback({ db: fakeDb(t), host, ledger: l, commit: true }))).toBe(1);
    expect(writebackExitCode(await migrateWriteback({ db: fakeDb(t), host, ledger: l, commit: true, clearStale: true }))).toBe(0);
  });

  it('refuses a ledger that disagrees with ACS_EXPECT_RESOURCE', async () => {
    await expect(
      migrateWriteback({ db: fakeDb(tables()), host, ledger: ledger(), commit: true, expectResource: OLD }),
    ).rejects.toThrow(/ACS_EXPECT_RESOURCE/);
  });

  it('refuses a ledger whose identities span two resources', () => {
    const l = ReplayLedger.ephemeral();
    l.recordIdentity('u-1', acs(NEW, 'a'));
    l.recordIdentity('u-2', acs(OLD, 'b'));
    expect(() => ledgerTargetGuid(l)).toThrow(/span 2 resources/);
  });
});

describe('PG_STATEMENT_TIMEOUT_MS', () => {
  it('defaults to two minutes, takes 0 for no limit, and refuses junk', () => {
    const was = process.env.PG_STATEMENT_TIMEOUT_MS;
    try {
      delete process.env.PG_STATEMENT_TIMEOUT_MS;
      expect(statementTimeoutMs()).toBe(120_000);
      process.env.PG_STATEMENT_TIMEOUT_MS = '0';
      expect(statementTimeoutMs()).toBe(0);
      process.env.PG_STATEMENT_TIMEOUT_MS = '10m';
      expect(() => statementTimeoutMs()).toThrow(/whole number/);
    } finally {
      if (was === undefined) delete process.env.PG_STATEMENT_TIMEOUT_MS;
      else process.env.PG_STATEMENT_TIMEOUT_MS = was;
    }
  });
});
