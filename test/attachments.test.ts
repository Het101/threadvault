import { describe, expect, it } from 'vitest';
import type { Rec } from '../src/mirror/types.ts';
import {
  checkFiles,
  filesToCopy,
  findAttachments,
  linksFrom,
  parseManifest,
  relinkContent,
  relinkRecords,
  toCsv,
  type ManifestRow,
  type Relinked,
} from '../src/migrate/attachments.ts';

function body(r: Relinked) {
  if (r.state !== 'change') throw new Error(`expected a change, got ${r.state}`);
  return JSON.parse(r.content) as Record<string, unknown>;
}

const src = 'https://oldacct.blob.core.windows.net/files/';
const settings = { sourcePrefix: src, targetPrefix: 'moved/' };
const when = '2025-01-01T00:00:00.000Z';
const header: Rec = {
  kind: 'thread',
  legacyThreadId: 't1',
  topic: '',
  createdOn: null,
  createdByAcsId: null,
  deletedOn: null,
  readerAcsId: '',
  ourThreadId: null,
};
const msg = (messageId: string, content: string | null, deletedOn: string | null = null): Rec => ({
  kind: 'message',
  legacyThreadId: 't1',
  messageId,
  sequenceId: '1',
  type: 'text',
  content,
  senderAcsId: null,
  senderDisplayName: null,
  ourSenderUserId: null,
  createdOn: when,
  editedOn: null,
  deletedOn,
  metadata: null,
});
const file = (url: string) => JSON.stringify({ displayFileName: 'lorem.pdf', azureFileName: url });
async function* stream<T>(rows: T[]) {
  yield* rows;
}
async function all<T>(it: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}
const okRow: ManifestRow = {
  legacyThreadId: 't1',
  legacyMessageId: 'm1',
  createdOn: when,
  sourceUrl: src + 'docs/lorem%20ipsum.pdf',
  sourceBlobName: 'docs/lorem ipsum.pdf',
  targetBlobPath: 'moved/docs/lorem ipsum.pdf',
  status: 'ok',
  mimeType: '',
  sizeBytes: '',
};

describe('findAttachments', () => {
  it('lists each live file under the source by its real blob name, without any SAS token', async () => {
    const rows = await all(
      findAttachments(
        stream([
          header,
          msg('m1', file(src + 'docs/lorem%20ipsum.pdf?sv=1&sig=secret')),
          msg('m2', 'plain words, not a file'),
          msg('m3', file(src + 'gone.pdf'), when),
        ]),
        settings,
      ),
    );
    expect(rows).toEqual([okRow]);
    expect(JSON.stringify(rows)).not.toContain('sig=');
  });

  it('keeps a row for every file it cannot move, saying why', async () => {
    const rows = await all(
      findAttachments(
        stream([
          msg('a', file('')),
          msg('b', file('docs/already-a-path.pdf')),
          msg('c', file('https://elsewhere.blob.core.windows.net/x/lorem.pdf')),
        ]),
        settings,
      ),
    );
    expect(rows.map((r) => [r.legacyMessageId, r.status, r.targetBlobPath])).toEqual([
      ['a', 'empty', ''],
      ['b', 'not a URL', ''],
      ['c', 'outside source', ''],
    ]);
  });
});

describe('relinkContent', () => {
  const links = linksFrom([{ ...okRow, mimeType: 'application/pdf', sizeBytes: '42' }]);

  it('points the file at its new path and adds the type and size it lacked', () => {
    expect(body(relinkContent(file(src + 'docs/lorem%20ipsum.pdf?sv=1&sig=secret'), links))).toEqual({
      displayFileName: 'lorem.pdf',
      azureFileName: 'moved/docs/lorem ipsum.pdf',
      mimeType: 'application/pdf',
      fileSizeInBytes: 42,
    });
  });

  it('fills the type and size on a message whose link was already moved', () => {
    expect(body(relinkContent(file('moved/docs/lorem ipsum.pdf'), links))).toMatchObject({ mimeType: 'application/pdf', fileSizeInBytes: 42 });
  });

  it('never overwrites a type the message already has', () => {
    const own = JSON.stringify({ azureFileName: src + 'docs/lorem%20ipsum.pdf', mimeType: 'text/plain' });
    expect(body(relinkContent(own, links)).mimeType).toBe('text/plain');
  });

  it('reports a complete message as done and leaves everything else alone', () => {
    const done = JSON.stringify({
      azureFileName: 'moved/docs/lorem ipsum.pdf',
      mimeType: 'application/pdf',
      fileSizeInBytes: 42,
    });
    expect(relinkContent(done, links)).toEqual({ state: 'done' });
    expect(relinkContent(file(src + 'other.pdf'), links)).toEqual({ state: 'none' });
    expect(relinkContent('plain words', links)).toEqual({ state: 'none' });
    expect(relinkContent(null, links)).toEqual({ state: 'none' });
  });

  it('reads the file, type and size from the fields it is told to use', () => {
    const fields = { file: 'blob', type: 'contentType', size: 'bytes' };
    const r = relinkContent(JSON.stringify({ blob: src + 'docs/lorem%20ipsum.pdf' }), linksFrom([{ ...okRow, mimeType: 'application/pdf', sizeBytes: '42' }]), fields);
    expect(body(r)).toEqual({ blob: 'moved/docs/lorem ipsum.pdf', contentType: 'application/pdf', bytes: 42 });
  });

  it('ignores rows that are not ok', () => {
    expect(relinkContent(file(src + 'docs/lorem%20ipsum.pdf'), linksFrom([{ ...okRow, status: 'missing at target' }]))).toEqual({ state: 'none' });
  });
});

describe('relinkRecords', () => {
  it('rewrites message content in the stream and passes every other record through', async () => {
    const stats = { relinked: 0 };
    const out = await all(relinkRecords(stream([header, msg('m1', file(src + 'docs/lorem%20ipsum.pdf'))]), linksFrom([okRow]), stats));
    expect(out[0]).toEqual(header);
    expect(JSON.parse((out[1] as Extract<Rec, { kind: 'message' }>).content!).azureFileName).toBe('moved/docs/lorem ipsum.pdf');
    expect(stats.relinked).toBe(1);
  });
});

describe('manifest CSV', () => {
  it('round trips names holding commas, quotes and line breaks', () => {
    const tricky = { ...okRow, sourceBlobName: 'a,"b"\nc.pdf', targetBlobPath: 'moved/a,"b"\nc.pdf', sizeBytes: '7' };
    expect(parseManifest(toCsv([okRow, tricky]))).toEqual([okRow, tricky]);
  });

  it('refuses a file that is not a manifest', () => {
    expect(() => parseManifest('a,b\n1,2\n')).toThrow(/manifest/);
  });
});

describe('filesToCopy', () => {
  it('lists each file once, keeping copies still missing or different and dropping what cannot be copied', () => {
    const rows: ManifestRow[] = [
      okRow,
      { ...okRow, legacyMessageId: 'm2' },
      { ...okRow, legacyMessageId: 'm3', sourceBlobName: 'b.png', status: 'missing at target' },
      { ...okRow, legacyMessageId: 'm4', sourceBlobName: 'c.png', status: 'size differs' },
      { ...okRow, legacyMessageId: 'm5', sourceBlobName: 'gone.png', status: 'missing at source' },
      { ...okRow, legacyMessageId: 'm6', sourceBlobName: '', status: 'outside source' },
    ];
    expect(filesToCopy(rows)).toEqual(['docs/lorem ipsum.pdf', 'b.png', 'c.png']);
  });
});

describe('checkFiles', () => {
  type Head = { status: number; type?: string; length?: number; md5?: string };
  const sourceSas = 'https://oldacct.blob.core.windows.net/files?sv=1&sig=src';
  const targetSas = 'https://newacct.blob.core.windows.net/chat?sv=1&sig=dst';
  function fake(heads: Record<string, Head | Error[]>) {
    const seen: string[] = [];
    const fn = (url: string, init?: { method?: string }) => {
      seen.push(`${init?.method} ${url}`);
      const key = url.split('?')[0]!;
      const h = heads[key];
      if (Array.isArray(h)) {
        const e = h.shift();
        if (e) return Promise.reject(e);
        return fn(url.replace(key, key + '#retry'), init);
      }
      if (!h) return Promise.resolve(new Response(null, { status: 404 }));
      const headers = new Headers();
      if (h.type) headers.set('content-type', h.type);
      if (h.length !== undefined) headers.set('content-length', String(h.length));
      if (h.md5) headers.set('content-md5', h.md5);
      return Promise.resolve(new Response(null, { status: h.status, headers }));
    };
    return { fn, seen };
  }
  const row = (name: string): ManifestRow => ({
    ...okRow,
    sourceUrl: src + encodeURIComponent(name),
    sourceBlobName: name,
    targetBlobPath: 'moved/' + name,
  });

  it('takes the real type and size from the source, and confirms the copy matches', async () => {
    const { fn, seen } = fake({
      'https://oldacct.blob.core.windows.net/files/lorem%20ipsum.pdf': { status: 200, type: 'application/pdf', length: 42, md5: 'X' },
      'https://newacct.blob.core.windows.net/chat/moved/lorem%20ipsum.pdf': { status: 200, type: 'application/octet-stream', length: 42, md5: 'X' },
    });
    const rows = [row('lorem ipsum.pdf')];
    const report = await checkFiles(rows, { sourceSasUrl: sourceSas, targetSasUrl: targetSas, fetch: fn });
    expect(rows[0]).toMatchObject({ status: 'ok', mimeType: 'application/pdf', sizeBytes: '42' });
    expect(report).toMatchObject({ checked: 1, ok: 1 });
    expect(seen.every((s) => s.startsWith('HEAD ') && s.includes('sig='))).toBe(true);
  });

  it('works out the type from the extension when the source does not say', async () => {
    const { fn } = fake({
      'https://oldacct.blob.core.windows.net/files/photo.heic': { status: 200, type: 'application/octet-stream', length: 9 },
    });
    const rows = [row('photo.heic')];
    await checkFiles(rows, { sourceSasUrl: sourceSas, fetch: fn });
    expect(rows[0]).toMatchObject({ status: 'ok', mimeType: 'image/heic', sizeBytes: '9' });
  });

  it('marks each file that is missing or differs, and retries a dropped connection', async () => {
    const { fn } = fake({
      'https://oldacct.blob.core.windows.net/files/size.pdf': { status: 200, type: 'application/pdf', length: 5 },
      'https://newacct.blob.core.windows.net/chat/moved/size.pdf': { status: 200, length: 4 },
      'https://oldacct.blob.core.windows.net/files/md5.pdf': { status: 200, type: 'application/pdf', length: 5, md5: 'A' },
      'https://newacct.blob.core.windows.net/chat/moved/md5.pdf': { status: 200, length: 5, md5: 'B' },
      'https://oldacct.blob.core.windows.net/files/nocopy.pdf': { status: 200, type: 'application/pdf', length: 5 },
      'https://oldacct.blob.core.windows.net/files/flaky.pdf': [new TypeError('fetch failed')],
      'https://oldacct.blob.core.windows.net/files/flaky.pdf#retry': { status: 200, type: 'application/pdf', length: 5 },
      'https://newacct.blob.core.windows.net/chat/moved/flaky.pdf': { status: 200, length: 5 },
    });
    const rows = ['size.pdf', 'md5.pdf', 'nocopy.pdf', 'gone.pdf', 'flaky.pdf'].map(row);
    const report = await checkFiles(rows, { sourceSasUrl: sourceSas, targetSasUrl: targetSas, fetch: fn, retryDelayMs: 0 });
    expect(rows.map((r) => r.status)).toEqual(['size differs', 'md5 differs', 'missing at target', 'missing at source', 'ok']);
    expect(report).toMatchObject({ checked: 5, ok: 1, sizeDiffers: 1, md5Differs: 1, missingAtTarget: 1, missingAtSource: 1 });
  });

  it('stops at the first refusal of the SAS, instead of retrying every file, and never shows the token', async () => {
    const { fn, seen } = fake({
      'https://oldacct.blob.core.windows.net/files/a.pdf': { status: 403 },
      'https://oldacct.blob.core.windows.net/files/b.pdf': { status: 403 },
    });
    const run = checkFiles(['a.pdf', 'b.pdf'].map(row), { sourceSasUrl: sourceSas, fetch: fn, concurrency: 1, retryDelayMs: 0 });
    const err = await run.then(() => new Error('resolved'), (e: unknown) => e as Error);
    expect(err.message).toMatch(/source.*403/);
    expect(err.message).not.toContain('sig=');
    expect(seen).toHaveLength(1);
  });
});
