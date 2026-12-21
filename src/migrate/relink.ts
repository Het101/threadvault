import { isDeepStrictEqual } from 'node:util';
import type { ChatMessage, ChatThreadClient } from '@azure/communication-chat';
import { createAcs, probeResource } from '../acs/client.ts';
import { asCommunicationUserId, parseAcsId } from '../acs/identity.ts';
import { pool } from '../acs/pool.ts';
import { DEFAULT_FIELDS, linksFrom, relinkContent, type Fields, type ManifestRow } from './attachments.ts';
import type { ReplayLedger } from './state.ts';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const qid = (name: string) => `"${name.replace(/"/g, '""')}"`;

export type RelinkOptions = {
  connectionString: string;
  targetResourceGuid: string;
  ledger: ReplayLedger;
  manifest: ManifestRow[];
  fields?: Fields;
  readerAcsId?: string;
  threadIds?: string[];
  commit?: boolean;
  concurrency?: number;
};

function snapshot(post: ChatMessage) {
  return {
    id: post.id,
    type: post.type,
    deleted: !!post.deletedOn,
    created: post.createdOn ? new Date(post.createdOn).getTime() : 0,
    author: asCommunicationUserId(post.sender),
    content: post.content?.message ?? '',
    metadata: { ...post.metadata },
  };
}
type Post = ReturnType<typeof snapshot>;

async function correct(client: ChatThreadClient, before: Post, content: string) {
  const read = async () => snapshot(await client.getMessage(before.id));
  if (!isDeepStrictEqual(await read(), before)) return 'changed';
  try {
    await client.updateMessage(before.id, { content });
  } catch {
    // A lost response may still mean success. Never retry an edit blindly.
  }
  return isDeepStrictEqual(await read(), { ...before, content }) ? 'updated' : 'failed';
}

/**
 * Point already-replayed attachment messages at their moved files. Edits only
 * the file, type and size fields of the content, as the message's own sender
 * (ACS lets nobody else edit), and reads every edit back. Dry-run unless commit.
 */
export async function migrateRelink(opts: RelinkOptions) {
  const guid = opts.targetResourceGuid?.trim().toLowerCase();
  const onTarget = (id: string) => parseAcsId(id)?.resourceGuid === guid;
  if (!opts.connectionString || !guid || !uuid.test(guid)) throw new Error('Invalid target configuration');
  const reader = opts.readerAcsId ?? opts.ledger.migrator ?? undefined;
  if (!reader || !onTarget(reader))
    throw new Error('Pass a reader: --reader-acs-id must be a member of every thread on the target resource');
  const fields = opts.fields ?? DEFAULT_FIELDS;
  const links = linksFrom(opts.manifest);
  const selected = opts.threadIds && new Set(opts.threadIds);
  const threadIds = [...new Set(opts.manifest.filter((r) => r.status === 'ok').map((r) => r.legacyThreadId))].filter(
    (id) => !selected || selected.has(id),
  );
  const report = {
    commit: opts.commit === true,
    threads: threadIds.length,
    threadsUnavailable: 0,
    candidates: 0,
    updated: 0,
    alreadyCorrect: 0,
    notReplayed: 0,
    notOurs: 0,
    changed: 0,
    failed: 0,
  };
  if (report.commit && (await probeResource(opts.connectionString)).guid?.toLowerCase() !== guid)
    throw new Error('Target resource mismatch or probe failed');
  const acs = createAcs(opts.connectionString);
  // Only identities this tool minted: never edit a message a real user sent from the host app.
  const authors = new Set(opts.ledger.identities.values());
  if (opts.ledger.migrator) authors.add(opts.ledger.migrator);
  await pool(threadIds, opts.concurrency ?? 4, async (id) => {
    const target = opts.ledger.threads.get(id)?.target;
    if (!target) {
      report.threadsUnavailable++;
      return;
    }
    const todo: { before: Post; author: string; content: string }[] = [];
    try {
      for await (const post of (await acs.chatFor(reader)).getChatThreadClient(target).listMessages()) {
        if (post.type !== 'text' && post.type !== 'html') continue;
        const res = relinkContent(post.content?.message, links, fields);
        if (res.state === 'none') continue;
        if (res.state === 'done') {
          report.alreadyCorrect++;
          continue;
        }
        if (post.metadata?.replayed !== 'true') {
          report.notReplayed++;
          continue;
        }
        const author = asCommunicationUserId(post.sender);
        if (!author || !onTarget(author) || !authors.has(author)) {
          report.notOurs++;
          continue;
        }
        report.candidates++;
        todo.push({ before: snapshot(post), author, content: res.content });
      }
    } catch {
      report.threadsUnavailable++;
      return;
    }
    if (!report.commit) return;
    // Messages inside one thread stay serial.
    for (const t of todo) {
      try {
        report[await correct((await acs.chatFor(t.author)).getChatThreadClient(target), t.before, t.content)]++;
      } catch {
        report.failed++;
      }
    }
  });
  return report;
}

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> };
export type PreviewOptions = {
  db: Db;
  /** `table.column` or `schema.table.column`; identifiers are quoted, so case is kept. */
  columns: string[];
  manifest: ManifestRow[];
  fields?: Fields;
  commit?: boolean;
};

/**
 * Rewrite host-app copies of attachment messages, such as a thread's last
 * message preview, with the same rule as the messages themselves. Every
 * column is done in one transaction, and each update must hit exactly the rows
 * read, so a row that changes underneath rolls the whole run back.
 */
export async function relinkPreviews(opts: PreviewOptions) {
  const targets = opts.columns.map((spec) => {
    const parts = spec.split('.');
    if (parts.length < 2 || parts.length > 3 || !parts.every((p) => identifier.test(p)))
      throw new Error(`Invalid preview column "${spec}": use table.column or schema.table.column`);
    const column = qid(parts.pop()!);
    return { spec, table: parts.map(qid).join('.'), column };
  });
  const fields = opts.fields ?? DEFAULT_FIELDS;
  const links = linksFrom(opts.manifest);
  const like = '%' + JSON.stringify(fields.file).replace(/[\\%_]/g, '\\$&') + '%';
  const report = {
    commit: opts.commit === true,
    columns: [] as { column: string; rows: number; values: number; updated: number; alreadyDone: number }[],
  };
  await opts.db.query('BEGIN');
  try {
    for (const t of targets) {
      const { rows } = await opts.db.query(
        `SELECT ${t.column}::text AS v, count(*)::int AS n FROM ${t.table} WHERE ${t.column}::text LIKE $1 GROUP BY 1`,
        [like],
      );
      const c = { column: t.spec, rows: 0, values: 0, updated: 0, alreadyDone: 0 };
      for (const { v, n } of rows as { v: string; n: number }[]) {
        const res = relinkContent(v, links, fields);
        if (res.state === 'done') c.alreadyDone += n;
        if (res.state !== 'change') continue;
        c.rows += n;
        c.values++;
        if (!report.commit) continue;
        const u = await opts.db.query(`UPDATE ${t.table} SET ${t.column} = $1 WHERE ${t.column}::text = $2`, [
          res.content,
          v,
        ]);
        if (u.rowCount !== n) throw new Error(`Rows changed while relinking ${t.spec}; nothing was written`);
        c.updated += n;
      }
      report.columns.push(c);
    }
    await opts.db.query(report.commit ? 'COMMIT' : 'ROLLBACK');
  } catch (e) {
    await opts.db.query('ROLLBACK').catch(() => undefined);
    throw e;
  }
  return report;
}
