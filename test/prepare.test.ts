import { it, expect } from 'vitest';
import { prepare } from '../src/migrate/prepare.ts';
import { ReplayLedger } from '../src/migrate/state.ts';
import type { Rec } from '../src/mirror/types.ts';

it('folds aliases, drops participant-only keys, seeds and ensures without duplicates', async () => {
  const ledger = ReplayLedger.ephemeral();
  const guid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const acs = '8:acs:' + guid + '_x';
  const rows: Rec[] = [
    {
      kind: 'thread',
      legacyThreadId: 't',
      ourThreadId: null,
      topic: '',
      readerAcsId: 'r',
      createdOn: null,
      createdByAcsId: null,
      deletedOn: null,
    },
    ...['a', 'b', 'c'].map((acsId) => ({
      kind: 'participant' as const,
      legacyThreadId: 't',
      acsId,
      displayName: null,
      ourUserId: null,
    })),
  ];
  const got: Rec[] = [];
  const query = async (sql: string) =>
    sql === 'sys'
      ? [{ key: 'system', acs }]
      : sql === 'people'
        ? [{ acs: 'b', key: 'user' }]
        : sql === 'ensure'
          ? [{ thread: 't', key: 'subject' }]
          : [{ acs: acs + '2', key: 'user' }];
  for await (const row of prepare({
    source: (async function* () {
      yield* rows;
    })(),
    ledger,
    guid,
    query,
    seed: true,
    config: {
      mapQuery: 'people',
      systemQuery: 'sys',
      foldIds: ['a'],
      dropIds: ['c'],
      ensureSystem: true,
      ensureQuery: 'ensure',
      seedQuery: 'seed',
    },
  })) {
    got.push(row);
  }
  expect(got.flatMap((r) => (r.kind === 'participant' ? [r.ourUserId] : [])).sort()).toEqual([
    'subject',
    'system',
    'user',
  ]);
  expect(ledger.identities.get('user')).toBe(acs + '2');
  expect(ledger.identities.get('system')).toBe(acs);
});

it('sends folded authors as the system identity without a host author', async () => {
  const ledger = ReplayLedger.ephemeral();
  const guid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const sys = '8:acs:' + guid + '_sys';
  const msg = (messageId: string, senderAcsId: string): Rec => ({
    kind: 'message',
    legacyThreadId: 't',
    messageId,
    sequenceId: messageId,
    type: 'text',
    content: 'x',
    senderAcsId,
    senderDisplayName: null,
    ourSenderUserId: null,
    createdOn: '2026-01-01T00:00:00Z',
    editedOn: null,
    deletedOn: null,
    metadata: null,
  });
  const rows: Rec[] = [
    { kind: 'thread', legacyThreadId: 't', ourThreadId: null, topic: '', readerAcsId: 'r',
      createdOn: null, createdByAcsId: null, deletedOn: null },
    { kind: 'participant', legacyThreadId: 't', acsId: 'staff', displayName: null, ourUserId: null },
    { kind: 'participant', legacyThreadId: 't', acsId: 'bot', displayName: 'System User', ourUserId: null },
    msg('1', 'staff'),
    msg('2', 'bot'),
    msg('3', 'mapped'),
  ];
  const got: Rec[] = [];
  for await (const row of prepare({
    source: (async function* () {
      yield* rows;
    })(),
    ledger,
    guid,
    seed: false,
    query: async (sql) => (sql === 'sys' ? [{ key: 'system', acs: sys }] : [{ acs: 'mapped', key: 'user' }]),
    config: { mapQuery: 'people', systemQuery: 'sys', foldIds: ['staff'], foldDisplayName: 'System User' },
  }))
    got.push(row);
  const senders = got.flatMap((r) => (r.kind === 'message' ? [r.ourSenderUserId] : []));
  expect(senders).toEqual([null, null, 'user']);
  expect(ledger.identities.get('staff')).toBe(sys);
  expect(ledger.identities.get('bot')).toBe(sys);
});
