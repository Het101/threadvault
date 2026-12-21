import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ReplayLedger } from '../src/migrate/state.ts';
import type { ManifestRow } from '../src/migrate/attachments.ts';
import { migrateRelink, relinkPreviews } from '../src/migrate/relink.ts';

const guid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const sender = '8:acs:' + guid + '_1';
const reader = '8:acs:' + guid + '_2';
const stranger = '8:acs:' + guid + '_3';
const src = 'https://oldacct.blob.core.windows.net/files/';
const oldLink = JSON.stringify({ displayFileName: 'lorem.pdf', azureFileName: src + 'lorem%20ipsum.pdf' });
const newLink = JSON.stringify({
  displayFileName: 'lorem.pdf',
  azureFileName: 'moved/lorem ipsum.pdf',
  mimeType: 'application/pdf',
  fileSizeInBytes: 42,
});
const manifest: ManifestRow[] = [
  {
    legacyThreadId: 't1',
    legacyMessageId: 'm1',
    createdOn: '2025-01-01T00:00:00.000Z',
    sourceUrl: src + 'lorem%20ipsum.pdf',
    sourceBlobName: 'lorem ipsum.pdf',
    targetBlobPath: 'moved/lorem ipsum.pdf',
    status: 'ok',
    mimeType: 'application/pdf',
    sizeBytes: '42',
  },
];

type Post = {
  id: string;
  type: string;
  createdOn: Date;
  sender: { communicationUserId: string };
  content: { message: string };
  metadata: Record<string, string>;
};
const post = (id: string, author: string, metadata: Record<string, string> = { replayed: 'true', originalMessageId: 'm1' }): Post => ({
  id,
  type: 'text',
  createdOn: new Date('2026-01-01T00:00:00.000Z'),
  sender: { communicationUserId: author },
  content: { message: oldLink },
  metadata,
});

let posts: Post[];
let ledger: ReplayLedger;
const probe = vi.fn();
const update = vi.fn();
const chatFor = vi.fn();
vi.mock('../src/acs/client.ts', () => ({
  probeResource: () => probe() as unknown,
  createAcs: () => ({ chatFor }),
}));

beforeEach(() => {
  vi.resetAllMocks();
  ledger = ReplayLedger.ephemeral();
  ledger.recordIdentity('host-user', sender);
  ledger.recordThread('t1', { target: 'dest', done: true, messages: 1 }, ['m1']);
  posts = [post('p1', sender)];
  probe.mockResolvedValue({ guid });
  chatFor.mockImplementation((actor: string) =>
    Promise.resolve({
      getChatThreadClient: (target: string) => ({
        listMessages: async function* () {
          if (target !== 'dest') throw Object.assign(new Error('not found'), { statusCode: 404 });
          yield* structuredClone(posts);
        },
        getMessage: (id: string) => Promise.resolve(structuredClone(posts.find((p) => p.id === id))),
        updateMessage: (id: string, options: { content?: string }) => {
          update(actor, id, options);
          const p = posts.find((x) => x.id === id)!;
          // ACS lets only the sender edit a message.
          if (p.sender.communicationUserId !== actor) return Promise.reject(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
          if (options.content !== undefined) p.content = { message: options.content };
          return Promise.resolve();
        },
      }),
    }),
  );
});

function run(commit = false, extra: Partial<Parameters<typeof migrateRelink>[0]> = {}) {
  return migrateRelink({
    connectionString: 'mock',
    targetResourceGuid: guid,
    ledger,
    manifest,
    readerAcsId: reader,
    commit,
    ...extra,
  });
}

describe('migrateRelink', () => {
  it('counts what it would change in a dry run and writes nothing', async () => {
    expect(await run()).toMatchObject({ threads: 1, candidates: 1, updated: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it('edits the content as its sender, keeping metadata and sender, and checks it landed', async () => {
    expect(await run(true)).toMatchObject({ candidates: 1, updated: 1, failed: 0 });
    expect(update).toHaveBeenCalledWith(sender, 'p1', { content: newLink });
    expect(posts[0]).toMatchObject({ content: { message: newLink }, metadata: { replayed: 'true', originalMessageId: 'm1' } });
  });

  it('finds nothing left to do on a second run', async () => {
    await run(true);
    update.mockClear();
    expect(await run(true)).toMatchObject({ alreadyCorrect: 1, candidates: 0, updated: 0 });
    expect(update).not.toHaveBeenCalled();
  });

  it('leaves alone a message that changed after it was listed', async () => {
    const stale = structuredClone(posts);
    posts[0]!.metadata = { ...posts[0]!.metadata, later: 'edited since the listing' };
    const real = chatFor.getMockImplementation()!;
    chatFor.mockImplementation(async (actor: string) => {
      const client = await (real(actor) as Promise<{ getChatThreadClient: (t: string) => Record<string, unknown> }>);
      return {
        getChatThreadClient: (t: string) => ({
          ...client.getChatThreadClient(t),
          listMessages: async function* () {
            yield* structuredClone(stale);
          },
        }),
      };
    });
    expect(await run(true)).toMatchObject({ changed: 1, updated: 0 });
    expect(update).not.toHaveBeenCalled();
  });

  it('does not touch messages it did not replay, or whose sender it cannot act as', async () => {
    posts = [post('native', sender, {}), post('theirs', stranger)];
    expect(await run(true)).toMatchObject({ notReplayed: 1, notOurs: 1, candidates: 0 });
    expect(update).not.toHaveBeenCalled();
  });

  it('counts an edit whose response was lost once it reads back as landed', async () => {
    const real = chatFor.getMockImplementation()!;
    chatFor.mockImplementation(async (actor: string) => {
      const client = await (real(actor) as Promise<{ getChatThreadClient: (t: string) => Record<string, unknown> }>);
      return {
        getChatThreadClient: (t: string) => {
          const c = client.getChatThreadClient(t);
          return {
            ...c,
            updateMessage: async (id: string, o: { content?: string }) => {
              await (c.updateMessage as (i: string, o: { content?: string }) => Promise<void>)(id, o);
              throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
            },
          };
        },
      };
    });
    expect(await run(true)).toMatchObject({ updated: 1, failed: 0 });
  });

  it('reports a thread with no replay target instead of guessing one', async () => {
    const more = [...manifest, { ...manifest[0]!, legacyThreadId: 't2', legacyMessageId: 'm2' }];
    expect(await run(false, { manifest: more })).toMatchObject({ threads: 2, threadsUnavailable: 1 });
  });

  it('only visits the threads it is given', async () => {
    const more = [...manifest, { ...manifest[0]!, legacyThreadId: 't2', legacyMessageId: 'm2' }];
    expect(await run(false, { manifest: more, threadIds: ['t1'] })).toMatchObject({ threads: 1, threadsUnavailable: 0 });
  });

  it('refuses to write to a resource it was not told to expect', async () => {
    probe.mockResolvedValue({ guid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' });
    await expect(run(true)).rejects.toThrow(/target/i);
    expect(update).not.toHaveBeenCalled();
  });

  it('needs someone to read the threads as', async () => {
    await expect(run(false, { readerAcsId: undefined })).rejects.toThrow(/reader/i);
  });
});

describe('relinkPreviews', () => {
  type Table = Map<string, string[]>;
  function fakeDb(tables: Table, opts: { dropUpdate?: boolean } = {}) {
    const statements: string[] = [];
    const query = (sql: string, params: unknown[] = []) => {
      statements.push(sql.split(/\s+/)[0]!.toUpperCase());
      const table = [...tables.keys()].find((t) => sql.includes(t));
      const values = table ? tables.get(table)! : [];
      if (/^SELECT/i.test(sql)) {
        const like = String(params[0]).replace(/^%|%$/g, '').replace(/\\(.)/g, '$1');
        const counts = new Map<string, number>();
        for (const v of values) if (v.includes(like)) counts.set(v, (counts.get(v) ?? 0) + 1);
        return Promise.resolve({ rows: [...counts].map(([v, n]) => ({ v, n })), rowCount: counts.size });
      }
      if (/^UPDATE/i.test(sql)) {
        const [next, old] = params as [string, string];
        let n = 0;
        for (let i = 0; i < values.length; i++) {
          if (values[i] !== old) continue;
          values[i] = next;
          n++;
        }
        return Promise.resolve({ rows: [], rowCount: opts.dropUpdate ? n - 1 : n });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    };
    return { query, statements };
  }
  const columns = ['ChatThread.lastMessage', 'public.provider_views.lastMessage'];

  it('counts the previews it would change and writes nothing in a dry run', async () => {
    const tables: Table = new Map([['"ChatThread"', [oldLink, oldLink, 'hello']], ['"public"."provider_views"', [oldLink]]]);
    const { query, statements } = fakeDb(tables);
    const report = await relinkPreviews({ db: { query }, columns, manifest });
    expect(report.columns.map((c) => [c.rows, c.updated])).toEqual([[2, 0], [1, 0]]);
    expect(statements).not.toContain('UPDATE');
    expect(statements.at(-1)).toBe('ROLLBACK');
  });

  it('rewrites every preview in one transaction', async () => {
    const tables: Table = new Map([['"ChatThread"', [oldLink, oldLink, 'hello']], ['"public"."provider_views"', [oldLink]]]);
    const { query, statements } = fakeDb(tables);
    const report = await relinkPreviews({ db: { query }, columns, manifest, commit: true });
    expect(report.columns.map((c) => c.updated)).toEqual([2, 1]);
    expect(tables.get('"ChatThread"')).toEqual([newLink, newLink, 'hello']);
    expect(statements[0]).toBe('BEGIN');
    expect(statements.at(-1)).toBe('COMMIT');
  });

  it('rolls everything back when a row changes underneath it', async () => {
    const tables: Table = new Map([['"ChatThread"', [oldLink, oldLink]], ['"public"."provider_views"', [oldLink]]]);
    const { query, statements } = fakeDb(tables, { dropUpdate: true });
    await expect(relinkPreviews({ db: { query }, columns, manifest, commit: true })).rejects.toThrow(/changed/i);
    expect(statements).not.toContain('COMMIT');
    expect(statements.at(-1)).toBe('ROLLBACK');
  });

  it('refuses a column it cannot quote safely, before touching the database', async () => {
    const { query, statements } = fakeDb(new Map());
    await expect(relinkPreviews({ db: { query }, columns: ['x; drop table y.z'], manifest })).rejects.toThrow(/column/i);
    expect(statements).toEqual([]);
  });
});
