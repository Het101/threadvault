import { gunzipSync } from 'node:zlib';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { logError } from '../log.ts';

/**
 * How far a single thread got. `done` is only true once every message landed,
 * so an interrupted thread resumes from `messages` instead of being replayed
 * from the top into a duplicate.
 */
export type ThreadProgress = {
  target: string;
  messages: number;
  done: boolean;
};

type Entry =
  | { t: 'identity'; old: string; new: string }
  | {
      t: 'thread';
      legacy: string;
      target: string;
      messages: number;
      done: boolean;
      sent?: string[];
      actor?: string;
      unmapped?: string[];
    }
  | { t: 'migrator'; id: string; retired?: boolean };

/**
 * The append-only record of what a replay has already done.
 *
 * It holds two things a replay cannot afford to lose:
 *
 *   identities  old ACS id -> identity on the target resource. The only link
 *               between a replayed thread and the people in it.
 *   threads     source thread -> target thread, and how many of its messages
 *               have landed.
 *
 * Append-only on purpose. Rewriting a whole JSON file after every thread is
 * O(n) per thread and O(n^2) over an estate; appending one line is flat, and a
 * truncated final line costs one record rather than the entire ledger.
 *
 * Writes go through a held file descriptor without fsync: a crashed process
 * still leaves its writes in the OS buffer, and paying a disk flush per message
 * would cost more than re-replaying the handful a machine crash could lose.
 */
export class ReplayLedger {
  private compressed = false;
  private needsSeparator = false;
  readonly unmapped = new Map<string, Set<string>>();
  readonly sent = new Map<string, Set<string>>();
  readonly actors = new Map<string, string>();
  readonly migrators = new Set<string>();
  readonly identities = new Map<string, string>();
  readonly threads = new Map<string, ThreadProgress>();
  /**
   * The identity that created this replay's threads, while any of them is
   * unfinished. Only a thread's members can add to it, so a re-run must finish
   * a half-done thread as this identity, not as a fresh one.
   */
  migrator: string | null = null;
  private fd: number | null = null;

  /** In-memory only. Nothing is persisted; used when --state is not passed. */
  static ephemeral(): ReplayLedger {
    return new ReplayLedger();
  }

  static read(path: string, strict = false): ReplayLedger {
    const ledger = new ReplayLedger();
    ledger.load(path, true, strict);
    return ledger;
  }

  static snapshot(path: string) {
    const ledger = new ReplayLedger();
    ledger.load(path);
    return ledger;
  }

  static open(path: string, required = false): ReplayLedger {
    // A torn final gzip member makes the whole file unreadable, and a later
    // append after it cannot be decoded either. A plain ledger loses one line.
    if (path.endsWith('.gz'))
      throw new Error('Use a plain .jsonl path for a writable ledger; compressed state can only be read');
    const ledger = new ReplayLedger();
    // Read and handle absence, rather than asking whether the file exists and
    // then reading it. Between those two calls the file can be created,
    // removed or replaced, and the answer to the first is already stale by the
    // time the second runs.
    ledger.load(path, required);
    ledger.fd = openSync(path, 'a', 0o600);
    return ledger;
  }

  private load(path: string, required = false, strict = false): void {
    let text: string;
    try {
      this.compressed = path.endsWith('.gz');
      const bytes = readFileSync(path);
      text = (this.compressed && bytes.length ? gunzipSync(bytes) : bytes).toString('utf8');
    } catch (e) {
      // No ledger yet: this is the first run against this path.
      if (!required && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    this.needsSeparator = !!text && !text.endsWith('\n');
    const lines = text.split('\n');
    let skipped = 0;
    for (const [i, line] of lines.entries()) {
      if (!line.trim()) continue;
      let entry: Entry;
      try {
        entry = JSON.parse(line) as Entry;
      } catch {
        // A crash can truncate the final line. One lost record is recoverable;
        // refusing to read the rest of the ledger is not.
        skipped++;
        logError(`${path}: ignoring unreadable ledger line ${i + 1}`);
        continue;
      }
      if (entry?.t === 'identity' && entry.old && entry.new) {
        this.recordIdentity(entry.old, entry.new);
      } else if (entry?.t === 'thread' && entry.legacy && entry.target) {
        this.recordThread(
          entry.legacy,
          {
            target: entry.target,
            messages: Number(entry.messages) || 0,
            done: !!entry.done,
          },
          entry.sent,
          entry.actor,
          entry.unmapped,
        );
      } else if (entry?.t === 'migrator' && entry.id) {
        this.migrators.add(entry.id);
        // Merged ledgers interleave migrators: retiring one must not clear another.
        if (!entry.retired) this.migrator = entry.id;
        else if (this.migrator === entry.id) this.migrator = null;
      } else {
        skipped++;
      }
    }
    if (strict && skipped) throw new Error('Malformed ledger entries');
    if (skipped) logError(`${path}: ${skipped} ledger line(s) ignored`);
  }

  private append(entry: Entry): void {
    if (this.fd === null) return;
    const line = (this.needsSeparator ? '\n' : '') + JSON.stringify(entry) + '\n';
    this.needsSeparator = false;
    const bytes = Buffer.from(line);
    for (let pos = 0; pos < bytes.length; ) pos += writeSync(this.fd, bytes, pos, bytes.length - pos);
  }

  recordIdentity(oldAcsId: string, newAcsId: string): void {
    if (this.identities.has(oldAcsId) && this.identities.get(oldAcsId) !== newAcsId)
      throw new Error('Conflicting identity targets');
    this.identities.set(oldAcsId, newAcsId);
    this.append({ t: 'identity', old: oldAcsId, new: newAcsId });
  }

  recordThread(
    legacyThreadId: string,
    progress: ThreadProgress,
    sent?: string[],
    actor?: string,
    unmapped?: string[],
  ): void {
    const previous = this.threads.get(legacyThreadId);
    if (previous && previous.target !== progress.target) throw new Error('Conflicting thread targets');
    if (unmapped) {
      const missing = this.unmapped.get(legacyThreadId) ?? new Set<string>();
      for (const id of unmapped) missing.add(id);
      this.unmapped.set(legacyThreadId, missing);
    }
    if (actor) {
      this.actors.set(legacyThreadId, actor);
      this.migrators.add(actor);
    }
    if (sent) {
      const ids = this.sent.get(legacyThreadId) ?? new Set<string>();
      for (const id of sent) ids.add(id);
      this.sent.set(legacyThreadId, ids);
    }
    this.threads.set(legacyThreadId, progress);
    this.append({ t: 'thread', legacy: legacyThreadId, ...progress, sent, actor, unmapped });
  }

  recordMigrator(id: string): void {
    this.migrators.add(id);
    this.migrator = id;
    this.append({ t: 'migrator', id });
  }

  retireMigrator(id: string): void {
    this.migrator = null;
    this.append({ t: 'migrator', id, retired: true });
  }

  unfinishedThreads(): number {
    let n = 0;
    for (const p of this.threads.values()) if (!p.done) n++;
    return n;
  }

  /** Finished as of the last pass. Incremental replay may reopen it. */
  isDone(legacyThreadId: string): boolean {
    return this.threads.get(legacyThreadId)?.done === true;
  }

  close(): void {
    if (this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    }
  }
}
