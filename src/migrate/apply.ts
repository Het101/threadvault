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

type BufferedMessage = {
  content: string;
  senderDisplayName: string | undefined;
  metadata: Record<string, string>;
  /** Target-resource identity to send as, if this sender was mapped. */
  senderAcsId: string | null;
  createdOn: string;
  sequenceId: string;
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

/**
 * Oldest first. ACS lists a thread's messages newest first, so an extract holds
 * them in that order, and a replay that kept it put every conversation upside
 * down: hosts order by arrival, not by the original time in the metadata.
 * Original time first, the source's sequence as the tie-break.
 */
function oldestFirst(a: BufferedMessage, b: BufferedMessage): number {
  const t = Date.parse(a.createdOn) - Date.parse(b.createdOn);
  if (t) return t;
  return (Number(a.sequenceId) || 0) - (Number(b.sequenceId) || 0);
}

async function* refuseOmittedBodies(src: AsyncIterable<Rec>): AsyncGenerator<Rec> {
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
function senderIdentity(
  ledger: ReplayLedger,
  rec: Extract<Rec, { kind: 'message' }>,
): string | null {
  const ours = rec.ourSenderUserId?.trim() || resolveOriginalSenderUserId({ metadata: rec.metadata });
  if (ours) {
    const hit = ledger.identities.get(ours);
    if (hit) return hit;
  }
  return rec.senderAcsId ? ledger.identities.get(rec.senderAcsId) ?? null : null;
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
  const source = refuseOmittedBodies(opts.sourceStream);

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

  if (!opts.commit) {
    // Compared through the ledger, so a seeded key and the source key it
    // resolves to count once. Keys the ledger has not seen are compared as
    // written, which can only overcount.
    const resolve = (k: string) => ledger.identities.get(k) ?? k;
    const sourceKeys = new Map<string, Set<string>>();
    for await (const rec of source) {
      if (rec.kind === 'thread') {
        seenThreads.add(rec.legacyThreadId);
        if (ledger.isDone(rec.legacyThreadId)) stats.threadsResumed++;
        else stats.threads++;
      } else if (rec.kind === 'participant') {
        const keys = sourceKeys.get(rec.legacyThreadId) ?? new Set<string>();
        keys.add(resolve(identityKey(rec.ourUserId, rec.acsId)));
        sourceKeys.set(rec.legacyThreadId, keys);
        if (!ledger.isDone(rec.legacyThreadId)) stats.participants++;
      } else if (rec.kind === 'message') {
        if (ledger.isDone(rec.legacyThreadId)) stats.messagesAlreadySent++;
        else if (isReplayable(rec)) stats.messages++;
        else stats.skipped++;
      }
    }
    for (const [legacyId, keys] of ensure) {
      if (!seenThreads.has(legacyId) || ledger.isDone(legacyId)) continue;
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
    log(
      `Dry run: would replay ${stats.threads} thread(s), ${stats.participants} participant(s)${ensureNote}, ` +
        `${stats.messages} message(s)${skipNote}.${resumeNote} Pass --commit to write.`,
    );
    return stats;
  }

  const acs = createAcs(opts.connectionString);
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

  const getOrMintIdentity = async (key: string): Promise<string> => {
    const hit = ledger.identities.get(key);
    if (hit) return hit;
    const u = await withRetry(`createUser ${key}`, () => acs.identity.createUser());
    ledger.recordIdentity(key, u.communicationUserId);
    stats.identitiesMinted++;
    return u.communicationUserId;
  };

  let bufferParticipants: BufferedParticipant[] = [];
  let bufferMessages: BufferedMessage[] = [];
  let currentLegacyThreadId: string | null = null;

  const flushThread = async () => {
    const legacyId = currentLegacyThreadId;
    const reset = () => {
      bufferParticipants = [];
      bufferMessages = [];
      currentLegacyThreadId = null;
    };
    if (!legacyId) return reset();

    const progress = ledger.threads.get(legacyId);
    if (!progress) return reset();

    const targetThreadId = progress.target;
    // Messages this thread already delivered on an earlier run. Sending them
    // again is the duplicate-estate failure the ledger exists to prevent.
    const alreadySent = progress.messages;

    log(
      `Flushing thread ${legacyId} to target ${targetThreadId}` +
        (alreadySent ? ` (resuming after ${alreadySent} message(s))` : ''),
    );
    const tc = migratorChat.getChatThreadClient(targetThreadId);

    // Ensured participants join the source ones, once each, so a key the
    // source already lists (or that resolves to the same identity) is not
    // added twice.
    const onSource = new Set(bufferParticipants.map((p) => p.id.communicationUserId));
    let ensuredHere = 0;
    for (const key of ensure.get(legacyId) ?? []) {
      const id = await getOrMintIdentity(key);
      if (onSource.has(id)) continue;
      onSource.add(id);
      bufferParticipants.push({ id: { communicationUserId: id } });
      ensuredHere++;
    }

    // Participants are added before any message, so a thread that has already
    // delivered one has its participants in place.
    if (alreadySent === 0) {
      stats.participantsEnsured += ensuredHere;
      const batchSize = 50;
      for (let i = 0; i < bufferParticipants.length; i += batchSize) {
        const pBatch = bufferParticipants.slice(i, i + batchSize);
        await withRetry(`addParticipants ${targetThreadId}`, () =>
          tc.addParticipants({ participants: pBatch }),
        );
        stats.participants += pBatch.length;
      }
    }

    const onThread = new Set(bufferParticipants.map((p) => p.id.communicationUserId));
    let delivered = alreadySent;
    // Sorted before slicing, so a resumed thread skips the same oldest
    // messages it delivered first.
    bufferMessages.sort(oldestFirst);
    for (const msg of bufferMessages.slice(alreadySent)) {
      // Send as the real sender where we have one on this thread, so the ACS
      // sender and the metadata agree. Sending everything as the migrator is
      // exactly the misattribution `doctor` check 3 exists to catch.
      const asSender = msg.senderAcsId && onThread.has(msg.senderAcsId) ? msg.senderAcsId : null;
      const client = asSender
        ? (await acs.chatFor(asSender)).getChatThreadClient(targetThreadId)
        : tc;
      let attempted = false;
      await withRetry(`sendMessage ${targetThreadId}`, async () => {
        if (attempted && (await alreadyLanded(client, msg.metadata.originalMessageId))) return;
        attempted = true;
        await client.sendMessage(
          { content: msg.content },
          { senderDisplayName: msg.senderDisplayName, metadata: msg.metadata },
        );
      });
      delivered++;
      stats.messages++;
      ledger.recordThread(legacyId, { target: targetThreadId, messages: delivered, done: false });
    }

    ledger.recordThread(legacyId, { target: targetThreadId, messages: delivered, done: true });
    reset();
  };

  log(
    reused
      ? `Resuming as migrator ${migratorId}, which created the unfinished threads`
      : `Starting replay as migrator ${migratorId}`,
  );

  try {
    for await (const rec of source) {
      if (rec.kind === 'thread') {
        await flushThread();
        seenThreads.add(rec.legacyThreadId);
        if (ledger.isDone(rec.legacyThreadId)) {
          // Already replayed end to end. Do not create it again.
          stats.threadsResumed++;
          log(`Skipping thread ${rec.legacyThreadId} — already replayed`);
          continue;
        }
        currentLegacyThreadId = rec.legacyThreadId;
        log(`Replaying thread ${rec.legacyThreadId}`);

        const resumed = ledger.threads.get(rec.legacyThreadId);
        if (resumed) {
          // Created by an earlier run that died before finishing it. Reuse the
          // thread rather than stranding it and making a second one.
          stats.threads++;
          continue;
        }

        const res = await withRetry(`createThread ${rec.legacyThreadId}`, () =>
          migratorChat.createChatThread({ topic: rec.topic }),
        );
        if (res.chatThread?.id) {
          ledger.recordThread(rec.legacyThreadId, {
            target: res.chatThread.id,
            messages: 0,
            done: false,
          });
          stats.threads++;
        } else {
          logError(`Failed to create target thread for ${rec.legacyThreadId}`);
          currentLegacyThreadId = null;
        }
      } else if (rec.kind === 'participant') {
        if (ledger.isDone(rec.legacyThreadId)) continue;
        if (!currentLegacyThreadId && ledger.threads.has(rec.legacyThreadId)) {
          currentLegacyThreadId = rec.legacyThreadId;
        }
        const newAcsId = await getOrMintIdentity(identityKey(rec.ourUserId, rec.acsId));
        bufferParticipants.push({
          id: { communicationUserId: newAcsId },
          displayName: rec.displayName || undefined,
        });
      } else if (rec.kind === 'message') {
        if (ledger.isDone(rec.legacyThreadId)) {
          stats.messagesAlreadySent++;
          continue;
        }
        if (!currentLegacyThreadId && ledger.threads.has(rec.legacyThreadId)) {
          currentLegacyThreadId = rec.legacyThreadId;
        }
        if (!isReplayable(rec)) {
          stats.skipped++;
          continue;
        }
        bufferMessages.push({
          content: rec.content ?? '',
          senderDisplayName: rec.senderDisplayName || undefined,
          metadata: replayMetadata(rec),
          senderAcsId: senderIdentity(ledger, rec),
          createdOn: rec.createdOn,
          sequenceId: rec.sequenceId,
        });
      }
    }
    await flushThread();
    reportUnseenEnsured();
    log(
      `Migrate apply completed. Threads: ${stats.threads}, ` +
        `Participants: ${stats.participants}` +
        (stats.participantsEnsured ? ` (${stats.participantsEnsured} ensured)` : '') +
        `, Messages: ${stats.messages}, ` +
        `Identities minted: ${stats.identitiesMinted}, Control skipped: ${stats.skipped}` +
        (stats.threadsResumed ? `, Threads already done: ${stats.threadsResumed}` : ''),
    );
    return stats;
  } finally {
    const unfinished = ledger.unfinishedThreads();
    if (unfinished) {
      log(`Keeping migrator ${migratorId}: a re-run needs it to finish ${unfinished} thread(s)`);
    } else {
      await acs.identity.deleteUser({ communicationUserId: migratorId }).catch(() => undefined);
      ledger.retireMigrator(migratorId);
    }
  }
}
