import { isDeepStrictEqual } from 'node:util';
import type { ChatMessage, ChatThreadClient } from '@azure/communication-chat';
import { createAcs, probeResource } from '../acs/client.ts';
import { asCommunicationUserId, parseAcsId } from '../acs/identity.ts';
import { isReplayable, type Rec } from '../mirror/types.ts';
import type { ReplayLedger } from './state.ts';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
type Options = {
  connectionString: string;
  targetResourceGuid: string;
  sourceStream: AsyncIterable<Rec>;
  ledger: ReplayLedger;
  readerAcsId?: string;
  threadIds?: string[];
  commit?: boolean;
};
type Thread = { readers: Set<string>; messages: Map<string, { user: string; time: number }> };

// Finish validating the input before any edit. Retain only identifiers and timestamps.
async function index(opts: Options) {
  const selected = opts.threadIds && new Set(opts.threadIds);
  const threads = new Map<string, Thread>();
  for await (const row of opts.sourceStream) {
    const id = row.legacyThreadId;
    if (selected && !selected.has(id)) continue;
    if (!id?.trim()) throw new Error('Missing source thread ID');
    if (row.kind === 'thread') {
      if (threads.has(id)) throw new Error('Duplicate source thread');
      threads.set(id, { readers: new Set(), messages: new Map() });
      continue;
    }
    const thread = threads.get(id);
    if (!thread) throw new Error('Missing source thread header');
    if (row.kind === 'participant') {
      const reader = opts.ledger.identities.get(row.ourUserId?.trim() || row.acsId);
      if (reader) thread.readers.add(reader);
    } else if (row.kind === 'message' && isReplayable(row) && !row.deletedOn) {
      const user = row.ourSenderUserId?.trim() || '';
      if (user && !uuid.test(user)) throw new Error('Invalid sender UUID');
      const time = Date.parse(row.createdOn);
      if (!row.messageId?.trim() || !Number.isFinite(time))
        throw new Error('Invalid message ID or timestamp');
      if (thread.messages.has(row.messageId)) throw new Error('Duplicate source message');
      thread.messages.set(row.messageId, { user, time });
    }
  }
  if (!threads.size || (selected && selected.size !== threads.size))
    throw new Error('Missing selected source threads');
  const targets = new Set<string>();
  for (const progress of opts.ledger.threads.values()) {
    if (!progress.target || targets.has(progress.target))
      throw new Error('Missing or duplicate ledger target');
    targets.add(progress.target);
  }
  return threads;
}

function snapshot(post: ChatMessage) {
  return {
    id: post.id,
    type: post.type,
    deleted: !!post.deletedOn,
    author: asCommunicationUserId(post.sender),
    metadata: { ...post.metadata },
  };
}
type Post = ReturnType<typeof snapshot>;
async function scan(client: ChatThreadClient) {
  const matches = new Map<string, Post | null>();
  let native = 0;
  for await (const post of client.listMessages()) {
    if (post.type !== 'text' && post.type !== 'html') continue;
    if (post.metadata?.replayed !== 'true') {
      native++;
      continue;
    }
    const key = post.metadata.originalMessageId;
    if (key) matches.set(key, matches.has(key) ? null : snapshot(post));
  }
  return { matches, native };
}

async function correct(client: ChatThreadClient, post: Post, user: string) {
  const read = async () => snapshot(await client.getMessage(post.id));
  if (!isDeepStrictEqual(await read(), post)) return 'changed';
  const metadata = { ...post.metadata, originalSenderUserId: user };
  try {
    await client.updateMessage(post.id, { metadata });
  } catch {
    // A lost response may still mean success. Never retry an edit blindly.
  }
  return isDeepStrictEqual(await read(), { ...post, metadata }) ? 'updated' : 'failed';
}

export async function migrateReattribute(opts: Options) {
  const { ledger, connectionString } = opts;
  const guid = opts.targetResourceGuid?.trim().toLowerCase();
  const onTarget = (id: string) => parseAcsId(id)?.resourceGuid === guid;
  if (
    !connectionString ||
    !guid ||
    !uuid.test(guid) ||
    (opts.readerAcsId && !onTarget(opts.readerAcsId))
  )
    throw new Error('Invalid target configuration');
  const threads = await index(opts);
  const report = {
    commit: opts.commit === true,
    threads: threads.size,
    candidates: 0,
    updated: 0,
    alreadyCorrect: 0,
    unmapped: 0,
    native: 0,
    unavailable: 0,
    conflicts: 0,
    ambiguous: 0,
    missing: 0,
    changed: 0,
    failed: 0,
  };
  if (report.commit && (await probeResource(connectionString)).guid?.toLowerCase() !== guid)
    throw new Error('Target resource mismatch or probe failed');
  const acs = createAcs(connectionString);
  const authors = new Set(ledger.identities.values());
  if (ledger.migrator) authors.add(ledger.migrator);
  for (const [id, thread] of threads) {
    const progress = ledger.threads.get(id);
    if (!progress?.done) {
      report.unavailable++;
      continue;
    }
    const client = async (actor: string) =>
      (await acs.chatFor(actor)).getChatThreadClient(progress.target);
    let result: Awaited<ReturnType<typeof scan>> | undefined;
    for (const reader of opts.readerAcsId ? [opts.readerAcsId] : thread.readers) {
      if (!onTarget(reader)) continue;
      try {
        result = await scan(await client(reader));
        break;
      } catch {
        continue;
      }
    }
    if (!result) {
      report.unavailable++;
      continue;
    }
    report.native += result.native;
    const sent = ledger.sent.get(id);
    for (const [key, { user, time }] of thread.messages) {
      if (!user) {
        report.unmapped++;
        continue;
      }
      const post = result.matches.get(key);
      if (post === null) {
        report.ambiguous++;
        continue;
      }
      if (!post || post.deleted) {
        report.missing++;
        continue;
      }
      if ((sent && !sent.has(key)) || Date.parse(post.metadata.originalCreatedOn ?? '') !== time) {
        report.conflicts++;
        continue;
      }
      const current = post.metadata.originalSenderUserId;
      if (current) {
        if (current.toLowerCase() === user.toLowerCase()) report.alreadyCorrect++;
        else report.conflicts++;
        continue;
      }
      const author = post.author;
      if (!author || !onTarget(author) || !authors.has(author)) {
        report.unavailable++;
        continue;
      }
      report.candidates++;
      if (!report.commit) continue;
      try {
        report[await correct(await client(author), post, user)]++;
      } catch {
        report.failed++;
      }
    }
  }
  return report;
}
