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
  | { t: 'thread'; legacy: string; target: string; messages: number; done: boolean }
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

  static open(path: string): ReplayLedger {
    const ledger = new ReplayLedger();
    // Read and handle absence, rather than asking whether the file exists and
    // then reading it. Between those two calls the file can be created,
    // removed or replaced, and the answer to the first is already stale by the
    // time the second runs.
    ledger.load(path);
    ledger.fd = openSync(path, 'a');
    return ledger;
  }

  private load(path: string): void {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      // No ledger yet: this is the first run against this path.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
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
        this.identities.set(entry.old, entry.new);
      } else if (entry?.t === 'thread' && entry.legacy && entry.target) {
        this.threads.set(entry.legacy, {
          target: entry.target,
          messages: Number(entry.messages) || 0,
          done: !!entry.done,
        });
      } else if (entry?.t === 'migrator' && entry.id) {
        this.migrator = entry.retired ? null : entry.id;
      } else {
        skipped++;
      }
    }
    if (skipped) logError(`${path}: ${skipped} ledger line(s) ignored`);
  }

  private append(entry: Entry): void {
    if (this.fd === null) return;
    writeSync(this.fd, JSON.stringify(entry) + '\n');
  }

  recordIdentity(oldAcsId: string, newAcsId: string): void {
    this.identities.set(oldAcsId, newAcsId);
    this.append({ t: 'identity', old: oldAcsId, new: newAcsId });
  }

  recordThread(legacyThreadId: string, progress: ThreadProgress): void {
    this.threads.set(legacyThreadId, progress);
    this.append({ t: 'thread', legacy: legacyThreadId, ...progress });
  }

  recordMigrator(id: string): void {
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

  /** Threads fully replayed already. Resuming must not touch these at all. */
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
