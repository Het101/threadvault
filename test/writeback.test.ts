import { describe, expect, it } from 'vitest';
import type { HostMapping } from '../src/config.ts';
import type { PgClient } from '../src/db/pg.ts';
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

/** Just enough Postgres to run writeback's two statement shapes against arrays. */
function fakeDb(tables: Record<string, Record<string, string | null>[]>) {
  const statements: string[] = [];
  const db = {
    statements,
    query: async (sql: string, params?: [string[], string[]]) => {
      statements.push(sql.trim().split(/\s+/)[0]!);
      if (!params) return { rows: [], rowCount: 0 };
      const table = /(?:FROM|JOIN|UPDATE) "(Users|Threads)"/.exec(sql)![1]!;
      // SELECT t."<val>" AS cur ... ON t."<key>" = m.k OR t."<val>" = m.n
      const [valCol, keyCol] = [...sql.matchAll(/t\."(\w+)"/g)].map((m) => m[1]!);
      const [keys, vals] = params;
      const rows = tables[table]!;
      if (sql.startsWith('SELECT')) {
        const out = [];
        for (const [i, k] of keys.entries()) {
          for (const r of rows) {
            if (r[keyCol!] === k || r[valCol!] === vals[i]) out.push({ k, n: vals[i], cur: r[valCol!] });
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
