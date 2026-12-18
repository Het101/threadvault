import { describe, expect, it, vi, beforeEach } from 'vitest';
import { migrateApply } from '../src/migrate/apply.ts';
import type { Rec } from '../src/mirror/types.ts';
import { ReplayLedger } from '../src/migrate/state.ts';

const members = new Set<string>();
const createdUsers: string[] = [];
const createdThreads: Array<{ topic: string }> = [];
const addedParticipants: Array<{ id: { communicationUserId: string }; displayName?: string }> = [];
const sentMessages: Array<{ content: string; metadata?: Record<string, string> }> = [];
const chatForCalls: string[] = [];
const deletedUsers: string[] = [];
/** Sends that store the message and then fail, as a timeout after ACS committed it does. */
let landThenFail = 0;

vi.mock('../src/acs/client.ts', () => {
  return {
    probeResource: vi.fn().mockResolvedValue({
      host: 'mock.communication.azure.com',
      guid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    }),
    createAcs: vi.fn().mockImplementation(() => {
      let n = createdUsers.length;
      return {
        identity: {
          createUser: vi.fn().mockImplementation(async () => {
            n += 1;
            const communicationUserId = `8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_u${n}`;
            createdUsers.push(communicationUserId);
            return { communicationUserId };
          }),
          deleteUser: vi.fn().mockImplementation(async (u: { communicationUserId: string }) => {
            deletedUsers.push(u.communicationUserId);
          }),
        },
        chatFor: vi.fn().mockImplementation((acsId: string) => {
          chatForCalls.push(acsId);
          return Promise.resolve({
            createChatThread: vi.fn().mockImplementation(async (body: { topic: string }) => {
              createdThreads.push(body);
              return { chatThread: { id: `thread-${createdThreads.length}` } };
            }),
            getChatThreadClient: vi.fn().mockReturnValue({
              listParticipants: async function* () {
                for (const id of members) yield { id: { communicationUserId: id } };
              },
              addParticipants: vi
                .fn()
                .mockImplementation(async (body: { participants: typeof addedParticipants }) => {
                  for (const p of body.participants) addedParticipants.push(p);
                }),
              sendMessage: vi
                .fn()
                .mockImplementation(
                  async (body: { content: string }, opts?: { metadata?: Record<string, string> }) => {
                    sentMessages.push({ content: body.content, metadata: opts?.metadata });
                    if (landThenFail > 0) {
                      landThenFail--;
                      throw Object.assign(new Error('socket hang up'), { statusCode: 500 });
                    }
                    return { id: `msg-${sentMessages.length}` };
                  },
                ),
              listMessages: async function* () {
                for (const m of [...sentMessages].reverse()) yield { metadata: m.metadata };
              },
            }),
          });
        }),
      };
    }),
  };
});

async function* recs(items: Rec[]): AsyncIterable<Rec> {
  for (const item of items) yield item;
}

const fixture: Rec[] = [
  {
    kind: 'thread',
    ourThreadId: null,
    legacyThreadId: '19:old@thread.v2',
    topic: 'Care thread',
    createdOn: '2022-01-01T00:00:00.000Z',
    createdByAcsId: '8:acs:old_sys',
    deletedOn: null,
    readerAcsId: '8:acs:old_sys',
  },
  {
    kind: 'participant',
    legacyThreadId: '19:old@thread.v2',
    acsId: '8:acs:old_sys',
    displayName: 'System',
    ourUserId: 'u-sys',
  },
  {
    kind: 'participant',
    legacyThreadId: '19:old@thread.v2',
    acsId: '8:acs:old_user',
    displayName: 'Patient',
    ourUserId: 'u-user',
  },
  {
    kind: 'message',
    legacyThreadId: '19:old@thread.v2',
    messageId: 'm-1',
    type: 'text',
    sequenceId: '1',
    content: 'lorem ipsum',
    senderAcsId: '8:acs:old_user',
    senderDisplayName: 'Patient',
    ourSenderUserId: 'u-user',
    createdOn: '2022-01-01T12:00:00.000Z',
    editedOn: null,
    deletedOn: null,
    metadata: null,
  },
];

describe('migrateApply', () => {
  beforeEach(() => {
    createdUsers.length = 0;
    createdThreads.length = 0;
    addedParticipants.length = 0;
    sentMessages.length = 0;
  });

  it('dry-run counts records and writes nothing', async () => {
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });
    expect(stats).toMatchObject({ threads: 1, participants: 2, messages: 1, identitiesMinted: 0, skipped: 0 });
    expect(createdThreads).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
  });

  it('refuses when ACS_EXPECT_RESOURCE does not match the probed GUID', async () => {
    await expect(
      migrateApply({
        connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
        sourceStream: recs(fixture),
        targetResourceGuid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        commit: true,
      }),
    ).rejects.toThrow(/Target GUID mismatch/);
    expect(createdThreads).toHaveLength(0);
  });

  it('replays participants and stamps originalSenderUserId + originalCreatedOn', async () => {
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
    });
    expect(stats.threads).toBe(1);
    expect(stats.participants).toBe(2);
    expect(stats.messages).toBe(1);
    expect(addedParticipants).toHaveLength(2);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.metadata?.originalSenderUserId).toBe('u-user');
    expect(sentMessages[0]?.metadata?.originalCreatedOn).toBe('2022-01-01T12:00:00.000Z');
    expect(sentMessages[0]?.metadata?.replayed).toBe('true');
    expect(sentMessages[0]?.metadata?.originalSenderAcsId).toBe('8:acs:old_user');
  });

  it('does not send a message twice when a failed send had landed', async () => {
    landThenFail = 1;
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
    });
    expect(sentMessages).toHaveLength(1);
    expect(stats.messages).toBe(1);
  });
});

describe('migrateApply regressions', () => {
  beforeEach(() => {
    createdUsers.length = 0;
    createdThreads.length = 0;
    addedParticipants.length = 0;
    sentMessages.length = 0;
  });

  const control: Rec = {
    kind: 'message',
    legacyThreadId: '19:old@thread.v2',
    messageId: 'm-ctl',
    type: 'participantAdded',
    sequenceId: '2',
    content: null,
    senderAcsId: '8:acs:old_sys',
    senderDisplayName: null,
    ourSenderUserId: null,
    createdOn: '2022-01-01T12:01:00.000Z',
    editedOn: null,
    deletedOn: null,
    metadata: null,
  };

  it('replays oldest first, though ACS lists and extracts newest first', async () => {
    const m = fixture[3] as Extract<Rec, { kind: 'message' }>;
    const newestFirst: Rec[] = [
      fixture[0]!,
      fixture[1]!,
      fixture[2]!,
      { ...m, messageId: 'm-3', sequenceId: '3', content: 'third', createdOn: '2022-01-01T12:02:00.000Z' },
      { ...m, messageId: 'm-2', sequenceId: '2', content: 'second', createdOn: '2022-01-01T12:01:00.000Z' },
      { ...m, messageId: 'm-1', sequenceId: '1', content: 'first', createdOn: '2022-01-01T12:00:00.000Z' },
    ];
    await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(newestFirst),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
    });
    expect(sentMessages.map((x) => x.content)).toEqual(['first', 'second', 'third']);
  });

  it('does not replay ACS control messages as empty text', async () => {
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs([...fixture, control]),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
    });
    expect(stats.skipped).toBe(1);
    expect(stats.messages).toBe(1);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages.some((m) => m.content === '')).toBe(false);
  });

  it('reuses a supplied identity map instead of minting a rival set', async () => {
    const ledger = ReplayLedger.ephemeral();
    // Keyed on our own UUIDs, which is what survives a resource change.
    ledger.recordIdentity('u-sys', '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_kept-sys');
    ledger.recordIdentity('u-user', '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_kept-user');
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    });
    expect(stats.identitiesMinted).toBe(0);
    expect(addedParticipants.map((p) => p.id.communicationUserId)).toEqual([
      '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_kept-sys',
      '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_kept-user',
    ]);
  });

  it('records every minted identity in the ledger so the caller can persist it', async () => {
    const ledger = ReplayLedger.ephemeral();
    await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    });
    // Our UUIDs, not the ACS ids they happened to hold on the old resource.
    expect([...ledger.identities.keys()].sort()).toEqual(['u-sys', 'u-user']);
  });

  it('does not count participants or messages for a thread that failed to create', async () => {
    const orphan: Rec[] = [fixture[1]!, fixture[3]!];
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(orphan),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
    });
    expect(stats).toMatchObject({ threads: 0, participants: 0, messages: 0 });
    expect(sentMessages).toHaveLength(0);
  });
});

describe('migrateApply resume', () => {
  beforeEach(() => {
    createdUsers.length = 0;
    createdThreads.length = 0;
    addedParticipants.length = 0;
    sentMessages.length = 0;
  });

  it('marks a thread done once every message has landed', async () => {
    const ledger = ReplayLedger.ephemeral();
    await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    });
    expect(ledger.threads.get('19:old@thread.v2')).toEqual({
      target: 'thread-1',
      messages: 1,
      done: true,
    });
  });

  it('re-running a finished replay writes nothing at all', async () => {
    const ledger = ReplayLedger.ephemeral();
    const opts = {
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    };
    await migrateApply({ ...opts, sourceStream: recs(fixture) });
    createdThreads.length = 0;
    addedParticipants.length = 0;
    sentMessages.length = 0;

    const second = await migrateApply({ ...opts, sourceStream: recs(fixture) });
    // The duplicate-estate failure: without the ledger this creates the whole
    // thing a second time.
    expect(createdThreads).toHaveLength(0);
    expect(sentMessages).toHaveLength(0);
    expect(addedParticipants).toHaveLength(0);
    expect(second.threadsResumed).toBe(1);
    expect(second.threads).toBe(0);
  });

  it('resumes a half-delivered thread from the message it reached', async () => {
    const threeMessages: Rec[] = [
      fixture[0]!,
      fixture[1]!,
      fixture[2]!,
      fixture[3]!,
      { ...(fixture[3] as Extract<Rec, { kind: 'message' }>), messageId: 'm-2', content: 'dolor' },
      { ...(fixture[3] as Extract<Rec, { kind: 'message' }>), messageId: 'm-3', content: 'sit' },
    ];
    const ledger = ReplayLedger.ephemeral();
    members.clear();
    for (const key of ['u-user', 'u-sys']) {
      ledger.recordIdentity(key, key);
      members.add(key);
    }
    ledger.recordMigrator('active');
    sentMessages.push({ content: '', metadata: { originalMessageId: 'm-1', replayed: 'true' } });
    // An earlier run created the thread and delivered the first message.
    ledger.recordThread('19:old@thread.v2', { target: 'thread-existing', messages: 1, done: false });

    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(threeMessages),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    });

    expect(createdThreads).toHaveLength(0); // reused, not recreated
    expect(sentMessages.slice(1).map((m) => m.content)).toEqual(['dolor', 'sit']);
    expect(stats.messages).toBe(2);
    // Participants were already added by the earlier run.
    expect(addedParticipants).toHaveLength(0);
    members.clear();
    expect(ledger.threads.get('19:old@thread.v2')?.done).toBe(true);
  });

  it('keeps the migrator when a run dies mid-thread, and the re-run finishes as it', async () => {
    // Only a thread's members can add to it, and the migrator created it. A
    // fresh migrator on the re-run was refused 403 on a real estate.
    async function* diesAfterCreate(): AsyncIterable<Rec> {
      yield fixture[0]!;
      yield fixture[1]!;
      throw new Error('process killed');
    }
    const ledger = ReplayLedger.ephemeral();
    const opts = {
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    };
    chatForCalls.length = 0;
    deletedUsers.length = 0;

    await expect(migrateApply({ ...opts, sourceStream: diesAfterCreate() })).rejects.toThrow('process killed');
    const first = createdUsers[0]!;
    expect(ledger.migrator).toBe(first);
    expect(deletedUsers).toEqual([]);

    chatForCalls.length = 0;
    createdUsers.length = 0;
    await migrateApply({ ...opts, sourceStream: recs(fixture) });
    expect(chatForCalls[0]).toBe(first);
    // Only the patient the dead run never reached; no second migrator.
    expect(createdUsers).toHaveLength(1);
    expect(ledger.threads.get('19:old@thread.v2')?.done).toBe(true);
    // Nothing left to resume, so now it goes.
    expect(deletedUsers).toEqual([first]);
    expect(ledger.migrator).toBeNull();
  });

  it('starts a fresh migrator once the last one was retired', async () => {
    const ledger = ReplayLedger.ephemeral();
    ledger.recordMigrator('8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_gone');
    ledger.retireMigrator('8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_gone');
    chatForCalls.length = 0;
    await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    });
    expect(chatForCalls[0]).toBe(createdUsers[0]);
  });

  it('counts already-done work in a dry run instead of promising to redo it', async () => {
    const ledger = ReplayLedger.ephemeral();
    ledger.recordThread('19:old@thread.v2', { target: 'thread-1', messages: 1, done: true });
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fixture),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      ledger,
    });
    expect(stats).toMatchObject({ threads: 0, threadsResumed: 1, messages: 0, participants: 0 });
    expect(stats.messagesAlreadySent).toBe(1);
  });
});

describe('migrateApply identity mapping', () => {
  beforeEach(() => {
    createdUsers.length = 0;
    createdThreads.length = 0;
    addedParticipants.length = 0;
    sentMessages.length = 0;
    chatForCalls.length = 0;
  });

  it('mints one identity per person, not one per stale ACS id they ever had', async () => {
    // The same human, carrying two different ACS ids because an earlier
    // resource move re-minted them. Keying on the ACS id makes them two
    // people on the new resource, which is the bug this tool exists to stop.
    const sameUserTwice: Rec[] = [
      fixture[0]!,
      {
        kind: 'participant',
        legacyThreadId: '19:old@thread.v2',
        acsId: '8:acs:old-resource-a_alice',
        displayName: 'Alice',
        ourUserId: 'u-alice',
      },
      {
        kind: 'participant',
        legacyThreadId: '19:old@thread.v2',
        acsId: '8:acs:old-resource-b_alice',
        displayName: 'Alice',
        ourUserId: 'u-alice',
      },
    ];
    const ledger = ReplayLedger.ephemeral();
    const stats = await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(sameUserTwice),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    });
    expect(stats.identitiesMinted).toBe(1);
    const ids = new Set(addedParticipants.map((p) => p.id.communicationUserId));
    expect(ids.size).toBe(1);
  });

  it('attributes messages when replaying from the mirror, where senderAcsId is null', async () => {
    // sourcePostgres deliberately emits senderAcsId: null — that field names an
    // identity on a resource that may not exist. Attribution travels as
    // ourSenderUserId, so apply has to resolve the sender from that.
    const fromMirror: Rec[] = [
      fixture[0]!,
      {
        kind: 'participant',
        legacyThreadId: '19:old@thread.v2',
        acsId: '8:acs:old_alice',
        displayName: 'Alice',
        ourUserId: 'u-alice',
      },
      {
        kind: 'message',
        legacyThreadId: '19:old@thread.v2',
        messageId: 'm-1',
        type: 'text',
        sequenceId: '1',
        content: 'lorem ipsum',
        senderAcsId: null,
        senderDisplayName: 'Alice',
        ourSenderUserId: 'u-alice',
        createdOn: '2022-01-01T12:00:00.000Z',
        editedOn: null,
        deletedOn: null,
        metadata: null,
      },
    ];
    const ledger = ReplayLedger.ephemeral();
    await migrateApply({
      connectionString: 'endpoint=https://mock.communication.azure.com/;accesskey=mock',
      sourceStream: recs(fromMirror),
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      ledger,
    });

    const alice = ledger.identities.get('u-alice');
    expect(alice).toBeTruthy();
    // The message must go out AS Alice, not as the migrator — otherwise every
    // replayed message shows the wrong author, which is doctor's check 3.
    expect(chatForCalls).toContain(alice);
    expect(sentMessages[0]?.metadata?.originalSenderUserId).toBe('u-alice');
  });
});

describe('migrateApply --ensure-participants', () => {
  const CS = 'endpoint=https://mock.communication.azure.com/;accesskey=mock';
  const GUID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const T = '19:old@thread.v2';

  beforeEach(() => {
    createdUsers.length = 0;
    createdThreads.length = 0;
    addedParticipants.length = 0;
    sentMessages.length = 0;
  });

  it('adds a person the source left off, once, reusing a seeded identity', async () => {
    const ledger = ReplayLedger.ephemeral();
    ledger.recordIdentity('u-host-sys', '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_host-sys');
    const stats = await migrateApply({
      connectionString: CS,
      sourceStream: recs(fixture),
      targetResourceGuid: GUID,
      commit: true,
      ledger,
      // u-user is already a source participant; u-absent is not; u-host-sys is seeded.
      ensureParticipants: new Map([[T, ['u-user', 'u-absent', 'u-host-sys']]]),
    });

    const ids = addedParticipants.map((p) => p.id.communicationUserId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(ledger.identities.get('u-absent'));
    expect(ids).toContain('8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_host-sys');
    expect(stats.participants).toBe(4);
    expect(stats.participantsEnsured).toBe(2);
    expect(stats.ensuredThreadsNotInSource).toBe(0);
  });

  it('dry run counts ensured people the source lacks, and threads it never saw', async () => {
    const ledger = ReplayLedger.ephemeral();
    // Seeded so that the old ACS key and the user id resolve to one person.
    ledger.recordIdentity('8:acs:old_user', '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_same');
    ledger.recordIdentity('u-user', '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_same');
    const stats = await migrateApply({
      connectionString: CS,
      sourceStream: recs(fixture),
      targetResourceGuid: GUID,
      ledger,
      ensureParticipants: new Map([
        [T, ['8:acs:old_user', 'u-absent']],
        ['19:not-in-source@thread.v2', ['u-absent']],
      ]),
    });
    expect(stats.participantsEnsured).toBe(1);
    expect(stats.participants).toBe(3);
    expect(stats.ensuredThreadsNotInSource).toBe(1);
    expect(createdThreads).toHaveLength(0);
  });
});

describe('parseEnsureParticipants', () => {
  it('groups keys by thread and drops duplicate lines', async () => {
    const { parseEnsureParticipants } = await import('../src/migrate/apply.ts');
    const m = parseEnsureParticipants(
      '{"legacyThreadId":"19:a","key":"u-1"}\n\n{"legacyThreadId":"19:a","key":"u-1"}\n{"legacyThreadId":"19:a","key":"u-2"}\n',
    );
    expect(m.get('19:a')).toEqual(['u-1', 'u-2']);
  });

  it('refuses the whole file on one bad line', async () => {
    const { parseEnsureParticipants } = await import('../src/migrate/apply.ts');
    expect(() => parseEnsureParticipants('{"legacyThreadId":"19:a","key":"u-1"}\n{"legacyThreadId":"19:a"}\n')).toThrow(/line 2/);
    expect(() => parseEnsureParticipants('not json\n')).toThrow(/line 1/);
  });
});

describe('incremental replay', () => {
  const key = fixture[0]!.legacyThreadId;
  const msg = fixture[3] as Extract<Rec, { kind: 'message' }>;
  const next = { ...msg, sequenceId: '2', messageId: 'm-2', ourSenderUserId: 'mapped' };
  const options = {
    connectionString: 'mock',
    targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    commit: true,
  };
  const adminAcsId = '8:acs:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa_admin';
  let ledger: ReplayLedger;
  beforeEach(async () => {
    ledger = ReplayLedger.ephemeral();
    members.clear();
    members.add(adminAcsId);
    sentMessages.length = createdThreads.length = 0;
    await migrateApply({ ...options, ledger, sourceStream: recs(fixture) });
    addedParticipants.length = 0;
  });
  it('refuses growth without a member even if new threads come first', async () => {
    await expect(
      migrateApply({
        ...options,
        ledger,
        incremental: true,
        sourceStream: recs([{ ...fixture[0]!, legacyThreadId: 'new' }, ...fixture, next]),
      }),
    ).rejects.toThrow('--admin-acs-id');
    expect(createdThreads).toHaveLength(1);
  });
  it('joins a replacement migrator, changed sender and ensured member, then sends only the delta', async () => {
    const run = () =>
      migrateApply({
        ...options,
        ledger,
        incremental: true,
        adminAcsId,
        ensureParticipants: new Map([[key, ['extra']]]),
        sourceStream: recs([...fixture, next]),
      });
    expect(await run()).toMatchObject({ messages: 1, incremental: { grown: 1, newMessages: 1 } });
    const ids = addedParticipants.map((p) => p.id.communicationUserId);
    expect(ids).toContain(ledger.identities.get('mapped'));
    expect(ids).toContain(ledger.identities.get('extra'));
    expect(ids).toContain(deletedUsers.at(-1));
    expect(await run()).toMatchObject({ messages: 0, incremental: { unchanged: 1 } });
    expect(sentMessages).toHaveLength(2);
  });
  it('refuses missing or replaced history, even at equal length', async () => {
    for (const rows of [fixture.slice(0, 3), [...fixture.slice(0, 3), next]]) {
      await expect(
        migrateApply({ ...options, ledger, incremental: true, adminAcsId, sourceStream: recs(rows) }),
      ).rejects.toThrow(/prefix|shrunk/i);
    }
  });
  it('force skips known ids on a backfill', async () => {
    await migrateApply({
      ...options,
      ledger,
      incremental: true,
      adminAcsId,
      force: true,
      sourceStream: recs([...fixture, { ...next, sequenceId: '0' }]),
    });
    expect(sentMessages.map((m) => m.metadata?.originalMessageId)).toEqual(['m-1', 'm-2']);
  });
  it('fails before sending to a new thread when the admin lacks membership', async () => {
    members.clear();
    const first = fixture.map((r) => ({ ...r, legacyThreadId: 'new' }));
    await expect(
      migrateApply({
        ...options,
        ledger,
        incremental: true,
        adminAcsId,
        sourceStream: recs([...first, ...fixture, next]),
      }),
    ).rejects.toThrow('--admin-acs-id');
    expect(sentMessages).toHaveLength(1);
  });
  it('checks and upgrades a legacy completed prefix once', async () => {
    const old = ReplayLedger.ephemeral();
    old.recordThread(key, { target: 'thread-1', messages: 1, done: true });
    await migrateApply({
      ...options,
      ledger: old,
      incremental: true,
      adminAcsId,
      sourceStream: recs(fixture),
    });
    expect([...old.sent.get(key)!]).toEqual(['m-1']);
  });
  it('avoids minting on unchanged incremental commits', async () => {
    const before = createdUsers.length;
    await migrateApply({ ...options, ledger, incremental: true, sourceStream: recs(fixture) });
    expect(createdUsers.length).toBe(before);
  });
  it('refuses legacy count when target prefix differs', async () => {
    const old = ReplayLedger.ephemeral();
    old.recordThread(key, { target: 'thread-1', messages: 1, done: false });
    old.recordMigrator('active');
    await expect(
      migrateApply({ ...options, ledger: old, sourceStream: recs([...fixture.slice(0, 3), next]) }),
    ).rejects.toThrow(/prefix/i);
  });
  it('shares identities across workers and rejects conflicting targets', async () => {
    const state = ReplayLedger.ephemeral();
    const stats = await migrateApply({
      ...options,
      ledger: state,
      workers: 3,
      sourceStream: recs(
        Array.from({ length: 12 }, (_, i) =>
          fixture.map((r) => ({ ...r, legacyThreadId: String(i) })),
        ).flat(),
      ),
    });
    expect(stats.identitiesMinted).toBe(2);
    expect(stats.messages).toBe(12);
    expect(() => state.recordThread('0', { target: 'different', messages: 0, done: false })).toThrow(
      /conflict/i,
    );
  });
});

it('drains independent workers after a lane fails', async () => {
  const ledger = ReplayLedger.ephemeral();
  const bad = { ...fixture[3]!, kind: 'message' as const, messageId: '' } as Rec;
  await expect(
    migrateApply({
      connectionString: 'mock',
      targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      commit: true,
      workers: 2,
      ledger,
      sourceStream: recs([
        fixture[0]!,
        bad,
        ...fixture.map((r) => ({ ...r, legacyThreadId: 'second' })),
      ]),
    }),
  ).rejects.toThrow();
  expect(ledger.isDone('second')).toBe(true);
  expect(ledger.unfinishedThreads()).toBe(1);
});

it('plans growth, shrinkage and uncertain old counts without a client', async()=>{
  const {indexMessages,compare}=await import('../src/migrate/incremental.ts');
  const ledger=ReplayLedger.ephemeral();
  for (const id of ['a','b','c','d']) ledger.recordThread(id,{target:id,messages:id==='b'?2:1,done:true},
    id==='c'?undefined:id==='b'?['m-1','m-2']:['m-1']);
  const message=fixture[3] as Extract<Rec,{kind:'message'}>;
  const rows=['a','b','c','d','e'].flatMap(id=>[
    {...fixture[0]!,legacyThreadId:id},{...message,legacyThreadId:id},
    ...(id==='a'?[{...message,legacyThreadId:id,messageId:'m-2',sequenceId:'2'}]:[])
  ]);
  const {report}=compare(await indexMessages(recs(rows)),ledger);
  expect(report).toMatchObject({grown:1,shrunk:1,newMessages:1,unverified:1,newThreads:1});
});

describe('resume after a send that landed but was never recorded', () => {
  const three: Rec[] = [
    fixture[0]!,
    fixture[1]!,
    fixture[2]!,
    fixture[3]!,
    { ...(fixture[3] as Extract<Rec, { kind: 'message' }>), messageId: 'm-2', sequenceId: '2', content: 'b' },
    { ...(fixture[3] as Extract<Rec, { kind: 'message' }>), messageId: 'm-3', sequenceId: '3', content: 'c' },
  ];
  const opts = {
    connectionString: 'mock',
    targetResourceGuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    commit: true,
  };
  const landed = (id: string) => ({ content: '', metadata: { originalMessageId: id, replayed: 'true' } });
  beforeEach(() => {
    createdThreads.length = addedParticipants.length = sentMessages.length = 0;
    members.clear();
    members.add('active');
  });

  it('does not resend the message a killed run delivered after its last ledger line', async () => {
    const ledger = ReplayLedger.ephemeral();
    ledger.recordMigrator('active');
    ledger.recordThread('19:old@thread.v2', { target: 't', messages: 1, done: false }, ['m-1'], 'active');
    sentMessages.push(landed('m-1'), landed('m-2'));
    const stats = await migrateApply({ ...opts, ledger, sourceStream: recs(three) });
    expect(sentMessages.slice(2).map((m) => m.metadata?.originalMessageId)).toEqual(['m-3']);
    expect(stats.messages).toBe(1);
    expect([...ledger.sent.get('19:old@thread.v2')!]).toEqual(['m-1', 'm-2', 'm-3']);
    expect(ledger.threads.get('19:old@thread.v2')).toEqual({ target: 't', messages: 3, done: true });
  });

  it('trusts a target that is ahead of a count-only ledger instead of refusing the thread', async () => {
    const ledger = ReplayLedger.ephemeral();
    ledger.recordMigrator('active');
    ledger.recordThread('19:old@thread.v2', { target: 't', messages: 1, done: false });
    sentMessages.push(landed('m-1'), landed('m-2'));
    const stats = await migrateApply({ ...opts, ledger, sourceStream: recs(three) });
    expect(sentMessages.slice(2).map((m) => m.metadata?.originalMessageId)).toEqual(['m-3']);
    expect(stats.messages).toBe(1);
    expect(ledger.threads.get('19:old@thread.v2')?.messages).toBe(3);
  });

  it('still refuses a target that is behind the ledger, and names the thread', async () => {
    const ledger = ReplayLedger.ephemeral();
    ledger.recordMigrator('active');
    ledger.recordThread('19:old@thread.v2', { target: 't', messages: 2, done: false });
    sentMessages.push(landed('m-1'));
    await expect(migrateApply({ ...opts, ledger, sourceStream: recs(three) })).rejects.toThrow(
      /19:old@thread\.v2.*holds 1.*expects 2/,
    );
    expect(sentMessages).toHaveLength(1);
  });
});
