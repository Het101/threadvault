import { createHash } from 'node:crypto';
import { compare, indexMessages, oldestFirst, summary } from './incremental.ts';
import { asCommunicationUserId, belongsToResource } from '../acs/identity.ts';
import { createAcs, probeResource } from '../acs/client.ts';
import { isKnownGuid, resolveOriginalSenderUserId } from '../acs/identity.ts';
import { withRetry } from '../acs/retry.ts';
import { log, logError } from '../log.ts';
import { isReplayable, type Rec } from '../mirror/types.ts';
import { ReplayLedger } from './state.ts';

type BufferedParticipant = {
  id: { communicationUserId: string };
  displayName?: string;
};

/**
 * Did a send that failed in transit land anyway? A timeout or a 5xx can come
 * back after ACS stored the message, and a blind retry then posts it twice.
 * Sends are serial per thread, so a landed copy is among the newest few.
 */
async function alreadyLanded(
  client: {
    listMessages(o?: { maxPageSize?: number }): AsyncIterable<{ metadata?: Record<string, string> }>;
  },
  originalMessageId: string | undefined,
): Promise<boolean> {
  if (!originalMessageId) return false;
  let seen = 0;
  for await (const m of client.listMessages({ maxPageSize: 10 })) {
    if (m.metadata?.originalMessageId === originalMessageId) return true;
    if (++seen >= 10) break;
  }
  return false;
}

async function* refuseOmittedBodies(src: AsyncIterable<Rec> | Rec[]): AsyncGenerator<Rec> {
  for await (const rec of src) {
    if (rec.kind === 'message' && rec.bodiesOmitted) {
      throw new Error(
        'This extract was written with --no-bodies, so it holds no message text to replay. ' +
          'It is for `migrate plan` and `migrate verify`. Re-extract without the flag to apply it.',
      );
    }
    yield rec;
  }
}

export type ApplyOpts = {
  incremental?: boolean;
  adminAcsId?: string;
  force?: boolean;
  quiet?: boolean;
  workers?: number;
  reopen?: () => AsyncIterable<Rec>;
  connectionString: string;
  sourceStream: AsyncIterable<Rec>;
  targetResourceGuid: string;
  /** Writes nothing unless true. Default is dry-run. */
  commit?: boolean;
  /**
   * Record of what this replay has already done — minted identities and
   * per-thread progress. Pass a persisted one to make the replay resumable;
   * omit it and an interrupted run has no way to avoid duplicating everything
   * it already wrote.
   */
  ledger?: ReplayLedger;
  /**
   * Extra participants every replayed thread must end up with, keyed by
   * legacyThreadId; values are ledger keys (our user id, or an old ACS id).
   *
   * The source's participant list is not always the host's. A provider that
   * only added a person once they spoke leaves them off most threads, and a
   * host that assumes they are on every thread then gets `Forbidden` the first
   * time they reply. Keys resolve through the ledger like any participant, so
   * a seeded key reuses its identity and an unknown one is minted and recorded.
   */
  ensureParticipants?: Map<string, string[]>;
};

export type ApplyStats = {
  incremental?: ReturnType<typeof compare>['report'];
  threads: number;
  participants: number;
  /** Of `participants`, those added by ensureParticipants, not the source. */
  participantsEnsured: number;
  /** ensureParticipants threads that never appeared in the source. */
  ensuredThreadsNotInSource: number;
  messages: number;
  identitiesMinted: number;
  /** ACS control messages (participantAdded, topicUpdated, ...) not replayed. */
  skipped: number;
  /** Threads a previous run already finished. */
  threadsResumed: number;
  /** Messages a previous run already delivered. */
  messagesAlreadySent: number;
};

/**
 * What one person is called in the ledger.
 *
 * Our own UUID where we have it, because that is the identifier that survives
 * a resource change — the ACS id is the thing that does not. Keying on the ACS
 * id means somebody who was re-minted at some point arrives on the new resource
 * as two different people, which is the misattribution this tool exists to
 * prevent. Falls back to the ACS id for a JSONL extract, which carries no UUID.
 */
function identityKey(ourUserId: string | null, acsId: string): string {
  const ours = ourUserId?.trim();
  return ours ? ours : acsId;
}

/**
 * The target identity to send a message as.
 *
 * Tries our UUID first: `sourcePostgres` deliberately emits a null senderAcsId,
 * so a mirror replay resolved by ACS id alone would find nobody and send every
 * message as the migrator — exactly the wrong-author defect `doctor` check 3
 * reports.
 */
function senderIdentity(ledger: ReplayLedger, rec: Extract<Rec, { kind: 'message' }>): string | null {
  const ours = rec.ourSenderUserId?.trim() || resolveOriginalSenderUserId({ metadata: rec.metadata });
  if (ours) {
    const hit = ledger.identities.get(ours);
    if (hit) return hit;
  }
  return rec.senderAcsId ? (ledger.identities.get(rec.senderAcsId) ?? null) : null;
}

function replayMetadata(rec: Extract<Rec, { kind: 'message' }>): Record<string, string> {
  const meta: Record<string, string> = rec.metadata ? { ...rec.metadata } : {};
  const ourSender = rec.ourSenderUserId || resolveOriginalSenderUserId({ metadata: rec.metadata });
  if (ourSender) meta.originalSenderUserId = ourSender;
  if (rec.senderAcsId) meta.originalSenderAcsId = rec.senderAcsId;
  meta.originalCreatedOn = rec.createdOn;
  meta.originalMessageId = rec.messageId;
  meta.replayed = 'true';
  return meta;
}

/**
 * Parse an --ensure-participants file: JSONL, one `{"legacyThreadId", "key"}`
 * per line. Strict, unlike the ledger: a skipped line here is somebody locked
 * out of a thread, so any malformed line refuses the whole file.
 */
export function parseEnsureParticipants(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [i, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let d: { legacyThreadId?: unknown; key?: unknown };
    try {
      d = JSON.parse(line) as { legacyThreadId?: unknown; key?: unknown };
    } catch {
      throw new Error(`--ensure-participants line ${i + 1} is not JSON`);
    }
    const t = typeof d?.legacyThreadId === 'string' ? d.legacyThreadId.trim() : '';
    const k = typeof d?.key === 'string' ? d.key.trim() : '';
    if (!t || !k) {
      throw new Error(`--ensure-participants line ${i + 1} needs a non-empty legacyThreadId and key`);
    }
    const keys = out.get(t) ?? [];
    if (!keys.includes(k)) keys.push(k);
    out.set(t, keys);
  }
  return out;
}

/**
 * Replay a Rec stream onto a target ACS resource.
 *
 * Always restores participants. Always writes originalSenderUserId /
 * originalCreatedOn onto replayed messages. Dry-run unless `commit`.
 *
 * Resumable when given a persisted ledger: finished threads are skipped
 * entirely and a half-delivered thread continues from the message it reached,
 * so an interrupted replay can be re-run without duplicating the estate.
 */
export async function migrateApply(opts: ApplyOpts): Promise<ApplyStats> {
  const probe = await probeResource(opts.connectionString);
  if (!isKnownGuid(probe.guid)) {
    throw new Error(`Could not probe target ACS: ${probe.error ?? 'unknown error'}`);
  }
  if (probe.guid !== opts.targetResourceGuid) {
    throw new Error(
      `Target GUID mismatch. Expected ${opts.targetResourceGuid}, but target is ${probe.guid}`,
    );
  }

  const stats: ApplyStats = {
    threads: 0,
    participants: 0,
    participantsEnsured: 0,
    ensuredThreadsNotInSource: 0,
    messages: 0,
    identitiesMinted: 0,
    skipped: 0,
    threadsResumed: 0,
    messagesAlreadySent: 0,
  };

  const ledger = opts.ledger ?? ReplayLedger.ephemeral();

  // A --no-bodies extract carries every field except the one apply sends.
  // Replaying it would post an empty message for each real one, in the right
  // thread, from the right person, at the right time: convincing, and not
  // recoverable without re-extracting. Refused at the stream so that both the
  // dry run and the commit path hit it, and the dry run hits it first.
  let source = refuseOmittedBodies(opts.sourceStream);
  const workers = opts.workers ?? 1;
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 64)
    throw new Error('--workers must be 1 to 64');
  if (opts.force && !opts.incremental) throw new Error('--force requires --incremental');
  const acs = createAcs(opts.connectionString);
  const admin = opts.adminAcsId;
  if (admin && !belongsToResource(admin, probe.guid))
    throw new Error('--admin-acs-id must belong to the target');
  const originalActor = ledger.migrator;
  // Legacy unfinished records lack an actor. Never assume a migrator
  // minted on this pass created a thread from a previous pass.
  const sourceActor = (id: string) => {
    const actor = ledger.actors.get(id);
    if (originalActor && (actor === originalActor || (!actor && !ledger.isDone(id))))
      return originalActor;
    if (!admin)
      throw new Error(
        'Resuming with a different migrator requires --admin-acs-id for an existing member',
      );
    return admin;
  };
  const rosters = new Map<string, Set<string>>();
  async function roster(id: string) {
    const actor = sourceActor(id);
    const reader = (await acs.chatFor(actor)).getChatThreadClient(ledger.threads.get(id)!.target);
    const ids = await withRetry('listParticipants', async () => {
      const result = new Set<string>();
      for await (const p of reader.listParticipants()) {
        const user = asCommunicationUserId(p.id);
        if (user) result.add(user);
      }
      return result;
    });
    if (actor === admin && !ids.has(actor))
      throw new Error('--admin-acs-id is not a member of a selected thread');
    return ids;
  }
  const recovered = new Map<string, string[]>();
  async function recover(id: string) {
    const p = ledger.threads.get(id)!;
    const tc = (await acs.chatFor(sourceActor(id))).getChatThreadClient(p.target);
    const ids: string[] = [];
    for await (const m of tc.listMessages()) {
      if (m.metadata?.replayed !== 'true') continue;
      if (!m.metadata.originalMessageId)
        throw new Error('Cannot establish legacy prefix: missing target ID');
      ids.push(m.metadata.originalMessageId);
    }
    // The target can be ahead of the ledger: a run killed after a send landed
    // but before its ledger line was written. The target is the truth then.
    // Behind it, or with duplicates, it is not a history we can resume from.
    if (ids.length < p.messages || new Set(ids).size !== ids.length) {
      throw new Error(
        `Cannot establish legacy prefix for ${id}: target holds ${ids.length} replayed message(s), ledger expects ${p.messages}`,
      );
    }
    recovered.set(id, ids.reverse());
  }
  let resume = new Set<string>();
  const skip = (id: string) => ledger.isDone(id) && !resume.has(id);
  const delivered = (id: string) => new Set(recovered.get(id) ?? ledger.sent.get(id));
  let total: number | undefined;
  if (opts.reopen && !opts.incremental && opts.commit && !opts.quiet) {
    total = 0;
    for await (const rec of refuseOmittedBodies(opts.reopen()))
      if (rec.kind === 'thread' && !skip(rec.legacyThreadId)) total++;
  }
  if (opts.incremental) {
    if (!opts.ledger) throw new Error('--incremental requires --state');
    const buffered: Rec[] = [];
    const input = source;
    async function* remember() {
      for await (const row of input) {
        if (!opts.reopen) buffered.push(row);
        yield row;
      }
    }
    const index = await indexMessages(remember());
    if (!index.size) throw new Error('No records read for incremental apply');
    const stale = [...index.keys()].filter((id) => {
      const p = ledger.threads.get(id);
      return p && delivered(id).size !== p.messages;
    });
    for (let i = 0; i < stale.length; i += 8) await Promise.all(stale.slice(i, i + 8).map(recover));
    const delta = compare(index, ledger, recovered);
    stats.incremental = delta.report;
    resume = delta.resume;
    total = resume.size + delta.report.newThreads;
    if (!opts.quiet) log(summary(delta.report));
    if (!opts.force && (delta.report.prefixMismatches || delta.report.shrunk)) {
      throw new Error(summary(delta.report) + '. Review changed history before using --force');
    }
    for (const id of resume) sourceActor(id);
    // Preflight every invitation before dispatching any new thread.
    for (const id of resume) {
      try {
        rosters.set(id, await roster(id));
      } catch {
        throw new Error('Cannot read target members. Check --admin-acs-id and target access');
      }
    }
    if (opts.commit) {
      for (const [id, ids] of recovered) {
        if (!resume.has(id))
          ledger.recordThread(id, { ...ledger.threads.get(id)!, messages: ids.length }, ids);
      }
    }
    source = refuseOmittedBodies(opts.reopen ? opts.reopen() : buffered);
  }

  const ensure = opts.ensureParticipants ?? new Map<string, string[]>();
  const seenThreads = new Set<string>();
  const reportUnseenEnsured = () => {
    stats.ensuredThreadsNotInSource = [...ensure.keys()].filter((t) => !seenThreads.has(t)).length;
    if (stats.ensuredThreadsNotInSource) {
      logError(
        `${stats.ensuredThreadsNotInSource} thread(s) in --ensure-participants are not in the source ` +
          'and were not touched. Check the file was built from the same extract.',
      );
    }
  };

  if (opts.incremental && opts.commit && total === 0) {
    stats.threadsResumed = stats.incremental?.unchanged ?? 0;
    return stats;
  }
  if (!opts.commit) {
    // Compared through the ledger, so a seeded key and the source key it
    // resolves to count once. Keys the ledger has not seen are compared as
    // written, which can only overcount.
    const resolve = (k: string) => ledger.identities.get(k) ?? k;
    const sourceKeys = new Map<string, Set<string>>();
    for await (const rec of source) {
      if (rec.kind === 'thread') {
        seenThreads.add(rec.legacyThreadId);
        if (skip(rec.legacyThreadId)) stats.threadsResumed++;
        else stats.threads++;
      } else if (rec.kind === 'participant') {
        const keys = sourceKeys.get(rec.legacyThreadId) ?? new Set<string>();
        keys.add(resolve(identityKey(rec.ourUserId, rec.acsId)));
        sourceKeys.set(rec.legacyThreadId, keys);
        if (!skip(rec.legacyThreadId)) stats.participants++;
      } else if (rec.kind === 'message') {
        if (
          skip(rec.legacyThreadId) ||
          (opts.incremental &&
            (ledger.sent.get(rec.legacyThreadId)?.has(rec.messageId) ||
              recovered.get(rec.legacyThreadId)?.includes(rec.messageId)))
        )
          stats.messagesAlreadySent++;
        else if (isReplayable(rec)) stats.messages++;
        else stats.skipped++;
      }
    }
    for (const [legacyId, keys] of ensure) {
      if (!seenThreads.has(legacyId) || skip(legacyId)) continue;
      const have = sourceKeys.get(legacyId) ?? new Set<string>();
      for (const k of new Set(keys.map(resolve))) {
        if (!have.has(k)) stats.participantsEnsured++;
      }
    }
    stats.participants += stats.participantsEnsured;
    reportUnseenEnsured();
    const ensureNote = stats.participantsEnsured
      ? ` (${stats.participantsEnsured} of them from --ensure-participants)`
      : '';
    const skipNote = stats.skipped ? `, skipping ${stats.skipped} ACS control message(s)` : '';
    const resumeNote = stats.threadsResumed
      ? ` Skipping ${stats.threadsResumed} thread(s) a previous run already finished.`
      : '';
    if (!opts.quiet)
      log(
        `Dry run: would replay ${stats.threads} thread(s), ${stats.participants} participant(s)${ensureNote}, ` +
          `${stats.messages} message(s)${skipNote}.${resumeNote} Pass --commit to write.`,
      );
    return stats;
  }

  // A thread only accepts participants from its members, and the migrator
  // created every thread. A re-run that minted a fresh migrator would be
  // refused (403) on each thread an earlier run left half done, so reuse the
  // one the ledger names.
  const reused = ledger.migrator;
  const migratorId = reused ?? (await acs.identity.createUser()).communicationUserId;
  if (!reused) ledger.recordMigrator(migratorId);
  const migratorChat = await acs.chatFor(migratorId).catch((e: unknown) => {
    if (!reused) throw e;
    throw new Error(
      `the ledger's migrator ${reused} cannot be used, so its unfinished threads cannot be resumed`,
      { cause: e },
    );
  });

  // One event loop owns the append-only ledger. Every lane awaits its
  // predecessor, and identity requests share a single in-flight promise.
  const pending = new Map<string, Promise<string>>();
  const getOrMintIdentity = (key: string) => {
    const hit = ledger.identities.get(key);
    if (hit) return Promise.resolve(hit);
    const active = pending.get(key);
    if (active) return active;
    const task = withRetry('createUser', () => acs.identity.createUser())
      .then((u) => {
        ledger.recordIdentity(key, u.communicationUserId);
        stats.identitiesMinted++;
        return u.communicationUserId;
      })
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  };

  type Thread = Extract<Rec, { kind: 'thread' }>;
  type Message = Extract<Rec, { kind: 'message' }>;
  type Group = {
    thread: Thread;
    participants: Extract<Rec, { kind: 'participant' }>[];
    messages: Message[];
  };
  const create = async (thread: Thread) => {
    const id = thread.legacyThreadId;
    const res = await withRetry('createThread', () =>
      migratorChat.createChatThread({ topic: thread.topic }),
    );
    if (!res.chatThread?.id) {
      logError('Failed to create target thread');
      return false;
    }
    ledger.recordThread(
      id,
      { target: res.chatThread.id, messages: 0, done: false },
      undefined,
      migratorId,
    );
    return true;
  };
  const started = Date.now();
  let completed = 0;
  let lastLog = started;
  async function flush(group: Group, existing: boolean) {
    const legacyId = group.thread.legacyThreadId;
    if (!existing && workers > 1 && !(await create(group.thread))) return;
    const progress = ledger.threads.get(legacyId)!;
    const target = progress.target;
    const tc = migratorChat.getChatThreadClient(target);
    const rows = group.messages.sort(oldestFirst);
    if (existing && delivered(legacyId).size !== progress.messages) {
      await recover(legacyId);
      if (recovered.get(legacyId)!.some((m, i) => rows[i]?.messageId !== m)) {
        throw new Error('Legacy prefix mismatch: use incremental plan to inspect changes');
      }
    }
    const sent = delivered(legacyId);
    const todo = rows.filter((m) => !sent.has(m.messageId));
    stats.messagesAlreadySent += rows.length - todo.length;
    const members = new Set<string>();
    if (existing) {
      const actor = sourceActor(legacyId);
      const reader = actor === migratorId ? tc : (await acs.chatFor(actor)).getChatThreadClient(target);
      for (const id of rosters.get(legacyId) ?? (await roster(legacyId))) members.add(id);
      if (actor !== migratorId && !members.has(migratorId)) {
        const result = await withRetry('join migrator', () =>
          reader.addParticipants({
            participants: [{ id: { communicationUserId: migratorId } }],
          }),
        );
        if (result?.invalidParticipants?.length)
          throw new Error('Could not join migrator with --admin-acs-id');
        members.add(migratorId);
      }
      ledger.recordThread(
        legacyId,
        { ...progress, messages: sent.size, done: false },
        recovered.get(legacyId),
        migratorId,
      );
      // A run killed between a landed send and its ledger line leaves the
      // target one message ahead of a ledger that still agrees with itself.
      // Sends are serial per thread, so only the first pending one can be it.
      const first = todo[0];
      if (
        !progress.done &&
        first &&
        (await withRetry('listMessages', () => alreadyLanded(tc, first.messageId)))
      ) {
        todo.shift();
        sent.add(first.messageId);
        stats.messagesAlreadySent++;
        ledger.recordThread(
          legacyId,
          { target, messages: sent.size, done: false },
          [first.messageId],
          migratorId,
          replayMetadata(first).originalSenderUserId ? undefined : [first.messageId],
        );
      }
    }
    stats.threads++;
    const wanted = new Map<string, BufferedParticipant>();
    // A resumed thread may have intentionally removed historical participants.
    // Only restore the original roster if the initial join may have been interrupted.
    for (const p of group.participants) {
      if (existing && (progress.done || progress.messages) && !p.ensured) continue;
      const id = await getOrMintIdentity(identityKey(p.ourUserId, p.acsId));
      wanted.set(id, { id: { communicationUserId: id }, displayName: p.displayName || undefined });
    }
    for (const key of ensure.get(legacyId) ?? []) {
      const id = await getOrMintIdentity(key);
      if (!wanted.has(id) && !members.has(id)) stats.participantsEnsured++;
      if (!wanted.has(id)) wanted.set(id, { id: { communicationUserId: id } });
    }
    if (existing) {
      for (const m of todo) {
        const key =
          m.ourSenderUserId?.trim() ||
          resolveOriginalSenderUserId({ metadata: m.metadata }) ||
          m.senderAcsId;
        if (!key) continue;
        const id = await getOrMintIdentity(key);
        if (!wanted.has(id)) wanted.set(id, { id: { communicationUserId: id } });
      }
    }
    const missing = [...wanted.values()].filter((p) => !members.has(p.id.communicationUserId));
    for (let i = 0; i < missing.length; i += 50) {
      const participants = missing.slice(i, i + 50);
      const result = await withRetry('addParticipants', () => tc.addParticipants({ participants }));
      if (result?.invalidParticipants?.length) throw new Error('Target rejected participants');
      for (const p of participants) members.add(p.id.communicationUserId);
      stats.participants += participants.length;
    }
    for (const msg of todo) {
      if (!msg.messageId || sent.has(msg.messageId))
        throw new Error('Missing or duplicate source message ID');
      const sender = senderIdentity(ledger, msg);
      const client =
        sender && members.has(sender) ? (await acs.chatFor(sender)).getChatThreadClient(target) : tc;
      const metadata = replayMetadata(msg);
      let attempted = false;
      await withRetry('sendMessage', async () => {
        if (attempted && (await alreadyLanded(client, msg.messageId))) return;
        attempted = true;
        await client.sendMessage(
          { content: msg.content ?? '' },
          {
            senderDisplayName: msg.senderDisplayName || undefined,
            metadata,
          },
        );
      });
      sent.add(msg.messageId);
      ledger.recordThread(
        legacyId,
        { target, messages: sent.size, done: false },
        [msg.messageId],
        migratorId,
        metadata.originalSenderUserId ? undefined : [msg.messageId],
      );
      stats.messages++;
    }
    ledger.recordThread(legacyId, { target, messages: sent.size, done: true }, undefined, migratorId);
    completed++;
    if (!opts.quiet && Date.now() - lastLog >= 30000) {
      lastLog = Date.now();
      const elapsed = Math.round((lastLog - started) / 1000);
      const eta = total ? Math.round((elapsed * (total - completed)) / completed) + 's' : 'unknown';
      log(
        `Threads ${completed}/${total ?? '?'}, messages ${stats.messages}, elapsed ${elapsed}s, ETA ${eta}`,
      );
    }
  }

  const lanes = new Map<number, Promise<void>>();
  const failures: unknown[] = [];
  let group: Group | undefined;
  async function schedule() {
    if (!group) return;
    const batch = group;
    group = undefined;
    const key = batch.thread.legacyThreadId;
    const existing = originallyPresent.has(key);
    if (workers === 1) return flush(batch, existing);
    const lane = createHash('sha256').update(key).digest().readUInt32BE() % workers;
    const prior = lanes.get(lane);
    if (prior) await prior;
    lanes.set(
      lane,
      flush(batch, existing).catch((error: unknown) => {
        failures.push(error);
      }),
    );
  }
  const originallyPresent = new Set(ledger.threads.keys());
  try {
    try {
      for await (const rec of source) {
        const id = rec.legacyThreadId;
        if (rec.kind === 'thread') {
          await schedule();
          if (seenThreads.has(id)) throw new Error('Duplicate source thread');
          seenThreads.add(id);
          if (skip(id)) {
            stats.threadsResumed++;
            continue;
          }
          if (workers === 1 && !originallyPresent.has(id) && !(await create(rec))) continue;
          group = { thread: rec, participants: [], messages: [] };
        } else if (group && group.thread.legacyThreadId === id) {
          if (rec.kind === 'participant') {
            if (workers === 1 && !originallyPresent.has(id))
              await getOrMintIdentity(identityKey(rec.ourUserId, rec.acsId));
            group.participants.push(rec);
          } else if (isReplayable(rec)) group.messages.push(rec);
          else stats.skipped++;
        } else if (rec.kind === 'message' && skip(id)) stats.messagesAlreadySent++;
        else if (group) throw new Error('Replay input must be grouped by thread');
      }
      await schedule();
    } finally {
      await Promise.all(lanes.values());
    }
    if (failures.length) throw failures[0];
    reportUnseenEnsured();
    if (!opts.quiet)
      log(
        `Migrate apply completed. Threads: ${stats.threads}, Participants: ${stats.participants}, Messages: ${stats.messages}, Identities minted: ${stats.identitiesMinted}, Control skipped: ${stats.skipped}, Threads already done: ${stats.threadsResumed}`,
      );
    return stats;
  } finally {
    const unfinished = ledger.unfinishedThreads();
    if (unfinished) {
      if (!opts.quiet)
        log(`Keeping migrator ${migratorId}: a re-run needs it to finish ${unfinished} thread(s)`);
    } else {
      await acs.identity.deleteUser({ communicationUserId: migratorId }).catch(() => undefined);
      ledger.retireMigrator(migratorId);
    }
  }
}
