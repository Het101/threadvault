import { beforeEach, expect, it, vi } from 'vitest';
import { ReplayLedger } from '../src/migrate/state.ts';
import type { Rec } from '../src/mirror/types.ts';
import { migrateReattribute } from '../src/migrate/reattribute.ts';

const guid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const hostId = '11111111-1111-4111-8111-111111111111';
const sender = '8:acs:' + guid + '_1';
const reader = '8:acs:' + guid + '_2';
const time = '2025-01-01T00:00:00.000Z';
const header: Rec = {
  kind: 'thread',
  legacyThreadId: 't',
  topic: '',
  createdOn: null,
  createdByAcsId: null,
  deletedOn: null,
  readerAcsId: '',
  ourThreadId: null,
};
const row: Extract<Rec, { kind: 'message' }> = {
  kind: 'message',
  legacyThreadId: 't',
  messageId: 'm',
  sequenceId: '1',
  type: 'text',
  createdOn: time,
  deletedOn: null,
  editedOn: null,
  metadata: null,
  content: null,
  ourSenderUserId: hostId,
  senderAcsId: null,
  senderDisplayName: null,
};
const original = { originalMessageId: 'm', replayed: 'true', originalCreatedOn: time, extra: '1' };
const post = (metadata: Record<string, string>) => ({
  id: 'p',
  type: 'text',
  sender: { communicationUserId: sender },
  metadata,
});
let posts: ReturnType<typeof post>[];
let ledger: ReplayLedger;
const probe = vi.fn();
const get = vi.fn();
const update = vi.fn();
const chatFor = vi.fn();
vi.mock('../src/acs/client.ts', () => ({
  probeResource: () => probe() as unknown,
  createAcs: () => ({ chatFor }),
}));
beforeEach(() => {
  vi.resetAllMocks();
  ledger = ReplayLedger.ephemeral();
  ledger.recordIdentity('system', sender);
  ledger.recordThread('t', { target: 'dest', done: true, messages: 1 }, ['m']);
  posts = [post({ ...original })];
  probe.mockResolvedValue({ guid });
  get.mockImplementation(() => Promise.resolve(structuredClone(posts[0])));
  update.mockImplementation((_id: string, options: { metadata: Record<string, string> }) => {
    posts[0]!.metadata = options.metadata;
    return Promise.resolve();
  });
  chatFor.mockImplementation((id: string) =>
    Promise.resolve({
      getChatThreadClient: () => ({
        listMessages: async function* () {
          yield* posts;
        },
        getMessage: id === sender ? get : undefined,
        updateMessage: id === sender ? update : undefined,
      }),
    }),
  );
});
function run(commit = false, rows: Rec[] = [header, row], threadIds?: string[]) {
  return migrateReattribute({
    connectionString: 'mock',
    targetResourceGuid: guid,
    ledger,
    readerAcsId: reader,
    commit,
    threadIds,
    sourceStream: (async function* () {
      yield* rows;
    })(),
  });
}
it('previews without a probe or mutation and reports counts only', async () => {
  const report = await run();
  expect(report).toMatchObject({ candidates: 1, updated: 0 });
  expect(JSON.stringify(report)).not.toContain(hostId);
  expect(probe).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});
it('uses the actual author, preserves metadata, reads back and is idempotent', async () => {
  expect(await run(true)).toMatchObject({ updated: 1 });
  expect(update).toHaveBeenCalledWith('p', { metadata: { ...original, originalSenderUserId: hostId } });
  expect(get).toHaveBeenCalledTimes(2);
  expect(await run(true)).toMatchObject({ alreadyCorrect: 1, updated: 0 });
  expect(update).toHaveBeenCalledTimes(1);
});
it('rejects a mismatched resource before editing', async () => {
  probe.mockResolvedValue({ guid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' });
  await expect(run(true)).rejects.toThrow(/target/i);
  expect(update).not.toHaveBeenCalled();
});
it('leaves native and conflicting attributions alone', async () => {
  posts = [post({}), post({ ...original, originalSenderUserId: 'other' })];
  expect(await run(true)).toMatchObject({ native: 1, conflicts: 1 });
  expect(update).not.toHaveBeenCalled();
});
it('skips a duplicated target and rejects ambiguous input', async () => {
  posts.push({ ...post(original), id: 'p2' });
  expect(await run(true)).toMatchObject({ ambiguous: 1 });
  await expect(run(true, [header, row, row])).rejects.toThrow(/duplicate/i);
  expect(update).not.toHaveBeenCalled();
});
it('rejects unselected missing threads and invalid UUIDs before writing', async () => {
  await expect(run(true, [header, row], ['absent'])).rejects.toThrow(/missing/i);
  await expect(run(true, [header, { ...row, ourSenderUserId: sender }])).rejects.toThrow(/UUID/);
  expect(update).not.toHaveBeenCalled();
});
it('skips unmapped sources, unfinished threads and timestamp mismatches', async () => {
  expect(await run(true, [header, { ...row, ourSenderUserId: null }])).toMatchObject({ unmapped: 1 });
  posts = [post({ ...original, originalCreatedOn: '2024-01-01' })];
  expect(await run(true)).toMatchObject({ conflicts: 1 });
  ledger.recordThread('t', { target: 'dest', done: false, messages: 1 });
  expect(await run(true)).toMatchObject({ unavailable: 1 });
  expect(update).not.toHaveBeenCalled();
});
it('does not overwrite a concurrent change', async () => {
  get.mockResolvedValue(post({ ...original, extra: '2' }));
  expect(await run(true)).toMatchObject({ changed: 1 });
  expect(update).not.toHaveBeenCalled();
});
it('reports forbidden edits without retrying as the reader or leaking errors', async () => {
  update.mockRejectedValue(new Error('synthetic-private-marker'));
  const r = await run(true);
  expect(r).toMatchObject({ failed: 1, updated: 0 });
  expect(JSON.stringify(r)).not.toContain('synthetic-private-marker');
  expect(update).toHaveBeenCalledTimes(1);
});
it('counts only confirmed corrections', async () => {
  update.mockResolvedValue(undefined);
  expect(await run(true)).toMatchObject({ failed: 1, updated: 0 });
});
it('does not use an unknown target author', async () => {
  posts[0]!.sender.communicationUserId = '8:acs:' + guid + '_3';
  expect(await run(true)).toMatchObject({ unavailable: 1 });
  expect(update).not.toHaveBeenCalled();
});
it('uses a mapped participant when there is no reader, including on count-only ledgers', async () => {
  const old = ReplayLedger.ephemeral();
  old.recordIdentity('system', sender);
  old.recordThread('t', { target: 'dest', done: true, messages: 1 });
  const participant: Rec = {
    kind: 'participant',
    legacyThreadId: 't',
    ourUserId: 'system',
    acsId: 'old',
    displayName: null,
  };
  const r = await migrateReattribute({
    connectionString: 'mock',
    targetResourceGuid: guid,
    ledger: old,
    commit: true,
    sourceStream: (async function* () {
      yield* [header, participant, row];
    })(),
  });
  expect(r.updated).toBe(1);
});
