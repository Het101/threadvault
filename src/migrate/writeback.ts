import { parseAcsId } from '../acs/identity.ts';
import type { HostMapping } from '../config.ts';
import { qid, type PgClient } from '../db/pg.ts';
import type { ReplayLedger } from './state.ts';

/**
 * Point the host application's rows at what `migrate apply` created.
 *
 * A replay leaves the host database exactly as it was: every thread row still
 * names a thread on the old resource, and every user still carries an identity
 * minted by it. The app then opens nothing. The ledger is the only record of
 * old -> new, so this reads it and updates two columns:
 *
 *   threads  externalId  old ACS thread id  -> replayed thread id
 *   users    acsId       (by our user id, or by old ACS id when the ledger
 *                        has no user id)  -> identity minted on the target
 *
 * Participants rows hold our user ids, not ACS ids, so nothing there changes.
 *
 * Two rules, both about not breaking something that currently works:
 *
 * - A thread the ledger has not finished is never written back. Pointing the
 *   app at it shows a conversation with messages missing.
 * - A user who already holds a *different* identity on the target resource is
 *   a conflict, and is left alone. That identity is in other threads on the
 *   target; overwriting it locks the user out of all of them. Seed the ledger
 *   with the existing identity before `apply` instead.
 */

export type WritebackSide = {
  /** Ledger entries considered. */
  inLedger: number;
  /** Host rows that will be (or were) updated. */
  updated: number;
  /** Ledger entries whose host row already holds the new value. */
  alreadyDone: number;
  /** Ledger entries with no host row at all. */
  unmatched: string[];
};

export type WritebackReport = {
  commit: boolean;
  targetResourceGuid: string | null;
  /** Other-resource identities the writeback leaves behind; staleCleared of them set to NULL. */
  users: WritebackSide & { conflicts: string[]; stale: string[]; staleCleared: number };
  threads: WritebackSide & { unfinished: string[] };
};

/** The one resource every new identity in the ledger was minted on. */
export function ledgerTargetGuid(ledger: ReplayLedger): string | null {
  const guids = new Set<string>();
  for (const id of ledger.identities.values()) {
    const g = parseAcsId(id)?.resourceGuid;
    if (!g) throw new Error(`Ledger identity is not an ACS id: ${id}`);
    guids.add(g);
  }
  if (guids.size > 1) {
    throw new Error(
      `Ledger identities span ${guids.size} resources (${[...guids].join(', ')}). ` +
        'One ledger is one replay into one resource; refusing to guess which.',
    );
  }
  return [...guids][0] ?? null;
}

type Row = { k: string; n: string; cur: string | null };

/**
 * Classify every ledger entry against the host table, then (with commit)
 * update the clean ones. The read is the same either way, so a dry run
 * reports exactly what --commit will do.
 */
async function side(
  db: PgClient,
  table: string,
  keyCol: string,
  valCol: string,
  pairs: [string, string][],
  commit: boolean,
  isConflict: (cur: string | null, next: string) => boolean = () => false,
): Promise<WritebackSide & { conflicts: string[] }> {
  const out = { inLedger: pairs.length, updated: 0, alreadyDone: 0, unmatched: [] as string[], conflicts: [] as string[] };
  if (!pairs.length) return out;

  const keys = pairs.map((p) => p[0]);
  const vals = pairs.map((p) => p[1]);
  // Match on the old key or on the new value, so a re-run after a commit
  // reads as done rather than as every row having vanished. Two equality joins,
  // not one `ON key = k OR val = n`: Postgres cannot hash an OR join, so that
  // form compares every ledger entry with every row (4.5 min for 24k x 20k,
  // past the statement timeout; this form takes under a second).
  const key = `t.${qid(keyCol)}::text`;
  const val = `t.${qid(valCol)}::text`;
  const from = `FROM unnest($1::text[], $2::text[]) AS m(k, n) JOIN ${qid(table)} t`;
  const { rows } = await db.query<Row>(
    `SELECT m.k, m.n, ${val} AS cur ${from} ON ${key} = m.k
     UNION ALL
     SELECT m.k, m.n, ${val} AS cur ${from} ON ${val} = m.n WHERE ${key} IS DISTINCT FROM m.k`,
    [keys, vals],
  );

  const seen = new Set<string>();
  const ok = new Map<string, string>();
  let okRows = 0; // rows, not keys: two host rows can share one old id
  for (const r of rows) {
    seen.add(r.k);
    if (r.cur === r.n) out.alreadyDone++;
    else if (isConflict(r.cur, r.n)) out.conflicts.push(r.k);
    else {
      ok.set(r.k, r.n);
      okRows++;
    }
  }
  out.unmatched = keys.filter((k) => !seen.has(k));

  if (!ok.size) return out;
  if (!commit) {
    out.updated = okRows;
    return out;
  }
  const res = await db.query(
    `UPDATE ${qid(table)} t SET ${qid(valCol)} = m.n
       FROM unnest($1::text[], $2::text[]) AS m(k, n)
      WHERE t.${qid(keyCol)}::text = m.k`,
    [[...ok.keys()], [...ok.values()]],
  );
  out.updated = res.rowCount ?? 0;
  return out;
}

/**
 * Users whose identity is on another resource and whom this writeback does not
 * move: a person with no thread to replay gets nothing minted, so they keep the
 * old resource's id. An app that only mints when the column is empty then hands
 * that dead id to the target forever, and their chat never opens. Cleared to
 * NULL, the app mints a fresh one on first use.
 */
async function staleUsers(
  db: PgClient,
  host: HostMapping,
  guid: string,
  ledgerUserIds: string[],
  ledgerOldAcsIds: string[],
  clear: boolean,
): Promise<{ ids: string[]; cleared: number }> {
  const id = `t.${qid(host.usersIdColumn)}::text`;
  const acsId = `t.${qid(host.usersAcsIdColumn)}::text`;
  const where = `${acsId} ~* '^8:acs:[0-9a-f-]{36}_' AND lower(substr(${acsId}, 7, 36)) <> $1
     AND NOT EXISTS (SELECT 1 FROM unnest($2::text[]) u(k) WHERE u.k = ${id})
     AND NOT EXISTS (SELECT 1 FROM unnest($3::text[]) o(k) WHERE o.k = ${acsId})`;
  const params = [guid, ledgerUserIds, ledgerOldAcsIds];
  const { rows } = await db.query<{ id: string }>(
    `SELECT ${id} AS id FROM ${qid(host.usersTable)} t WHERE ${where}`,
    params,
  );
  if (!clear || !rows.length) return { ids: rows.map((r) => r.id), cleared: 0 };
  const res = await db.query(`UPDATE ${qid(host.usersTable)} t SET ${qid(host.usersAcsIdColumn)} = NULL WHERE ${where}`, params);
  return { ids: rows.map((r) => r.id), cleared: res.rowCount ?? 0 };
}

export async function migrateWriteback(opts: {
  db: PgClient;
  host: HostMapping;
  ledger: ReplayLedger;
  commit: boolean;
  /** With commit: set stale other-resource identities to NULL. */
  clearStale?: boolean;
  /** ACS_EXPECT_RESOURCE, when set: must agree with the ledger. */
  expectResource?: string;
}): Promise<WritebackReport> {
  const { db, host, ledger, commit } = opts;

  const guid = ledgerTargetGuid(ledger);
  if (guid && opts.expectResource && guid !== opts.expectResource.toLowerCase()) {
    throw new Error(
      `The ledger replayed into ${guid}, but ACS_EXPECT_RESOURCE is ${opts.expectResource}. ` +
        'Writing these ids back would point the app at a resource it is not configured for.',
    );
  }

  // The ledger keys a person by our user id when the source had one, and by
  // their old ACS id otherwise (see identityKey in apply.ts).
  const byUserId: [string, string][] = [];
  const byOldAcsId: [string, string][] = [];
  for (const [key, next] of ledger.identities) {
    (key.startsWith('8:') ? byOldAcsId : byUserId).push([key, next]);
  }

  const threadPairs: [string, string][] = [];
  const unfinished: string[] = [];
  for (const [legacy, p] of ledger.threads) {
    if (p.done) threadPairs.push([legacy, p.target]);
    else unfinished.push(legacy);
  }

  // Holds a different identity on the target already: in use, do not clobber.
  const onTarget = (cur: string | null, next: string) =>
    !!cur && cur !== next && !!guid && parseAcsId(cur)?.resourceGuid === guid;

  if (commit) await db.query('BEGIN');
  try {
    const a = await side(db, host.usersTable, host.usersIdColumn, host.usersAcsIdColumn, byUserId, commit, onTarget);
    const b = await side(db, host.usersTable, host.usersAcsIdColumn, host.usersAcsIdColumn, byOldAcsId, commit, onTarget);
    const t = await side(db, host.threadsTable, host.threadsExternalIdColumn, host.threadsExternalIdColumn, threadPairs, commit);
    const stale = guid
      ? await staleUsers(db, host, guid, byUserId.map((p) => p[0]), byOldAcsId.map((p) => p[0]), commit && !!opts.clearStale)
      : { ids: [], cleared: 0 };
    if (commit) await db.query('COMMIT');

    return {
      commit,
      targetResourceGuid: guid,
      users: {
        inLedger: a.inLedger + b.inLedger,
        updated: a.updated + b.updated,
        alreadyDone: a.alreadyDone + b.alreadyDone,
        unmatched: [...a.unmatched, ...b.unmatched],
        conflicts: [...a.conflicts, ...b.conflicts],
        stale: stale.ids,
        staleCleared: stale.cleared,
      },
      threads: { ...t, unfinished },
    };
  } catch (e) {
    if (commit) await db.query('ROLLBACK').catch(() => undefined);
    throw e;
  }
}

export function writebackExitCode(r: WritebackReport): number {
  const left =
    r.users.unmatched.length +
    r.users.conflicts.length +
    r.users.stale.length - r.users.staleCleared +
    r.threads.unmatched.length +
    r.threads.unfinished.length;
  return left ? 1 : 0;
}

export function formatWriteback(r: WritebackReport): string {
  const verb = r.commit ? 'updated' : 'would update';
  const sample = (ids: string[]) =>
    ids.slice(0, 10).map((id) => `      ${id}`).concat(ids.length > 10 ? [`      ... and ${ids.length - 10} more`] : []);
  const lines = [
    r.commit ? 'Writeback committed.' : 'Dry run: nothing written. Pass --commit to update the host tables.',
    `target resource:   ${r.targetResourceGuid ?? '(no identities in ledger)'}`,
    `users:   ${r.users.inLedger} in ledger, ${verb} ${r.users.updated}, already done ${r.users.alreadyDone}`,
    `threads: ${r.threads.inLedger} finished in ledger, ${verb} ${r.threads.updated}, already done ${r.threads.alreadyDone}`,
  ];
  if (r.users.conflicts.length) {
    lines.push(
      `  CONFLICT ${r.users.conflicts.length} user(s) already hold a different identity on the target. Left alone:`,
      '    overwriting would lock them out of the threads that identity is already in. Seed the ledger',
      '    with their existing identity and re-run apply, so the replay uses it.',
      ...sample(r.users.conflicts),
    );
  }
  if (r.users.staleCleared) {
    lines.push(`  cleared ${r.users.staleCleared} stale identity(ies) from another resource; the app mints new ones on next use.`);
  } else if (r.users.stale.length) {
    lines.push(
      `  STALE ${r.users.stale.length} user(s) keep an identity from another resource that this writeback does not replace.`,
      '    Their chat will not open on the target. Pass --clear-stale (with --commit) to set it to NULL,',
      '    so the app mints a new one on next use.',
      ...sample(r.users.stale),
    );
  }
  if (r.users.unmatched.length) {
    lines.push(`  ${r.users.unmatched.length} ledger user(s) match no row in the users table:`, ...sample(r.users.unmatched));
  }
  if (r.threads.unmatched.length) {
    lines.push(
      `  ${r.threads.unmatched.length} replayed thread(s) match no row by external id. If this is most of them,`,
      '    the host rows do not hold the old ACS thread id; map them before writing back.',
      ...sample(r.threads.unmatched),
    );
  }
  if (r.threads.unfinished.length) {
    lines.push(
      `  ${r.threads.unfinished.length} thread(s) not finished replaying, not written back. Resume apply first:`,
      ...sample(r.threads.unfinished),
    );
  }
  return lines.join('\n');
}
