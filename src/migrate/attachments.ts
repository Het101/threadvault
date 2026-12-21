import { pool } from '../acs/pool.ts';
import type { Rec } from '../mirror/types.ts';

/**
 * Attachment messages whose content is JSON pointing at a file in another
 * storage account. A replay copies that JSON verbatim, so the link still points
 * at the old account, which is usually private and soon to be retired. These
 * helpers list the files to copy, check the copies, and rewrite the links.
 *
 * Match links by the manifest, never by text replace: a URL path is
 * %-encoded, so it is not the blob name the host app asks storage for.
 */
export type AttachmentSettings = {
  sourcePrefix: string;
  targetPrefix: string;
  field?: string;
  typeField?: string;
  sizeField?: string;
};
export type Fields = { file: string; type: string; size: string };
export type ManifestRow = {
  legacyThreadId: string;
  legacyMessageId: string;
  createdOn: string;
  sourceUrl: string;
  sourceBlobName: string;
  targetBlobPath: string;
  status: string;
  mimeType: string;
  sizeBytes: string;
};
export type Link = { target: string; mimeType?: string; size?: number };
export type Links = Map<string, Link>;
export type Relinked = { state: 'none' } | { state: 'done' } | { state: 'change'; content: string };

export const DEFAULT_FIELDS: Fields = { file: 'azureFileName', type: 'mimeType', size: 'fileSizeInBytes' };

export function fieldsFrom(s?: Partial<AttachmentSettings>): Fields {
  return {
    file: s?.field || DEFAULT_FIELDS.file,
    type: s?.typeField || DEFAULT_FIELDS.type,
    size: s?.sizeField || DEFAULT_FIELDS.size,
  };
}

function parseObject(content: string | null | undefined): Record<string, unknown> | null {
  const text = content?.trim();
  if (!text?.startsWith('{')) return null;
  try {
    const j = JSON.parse(text) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isUrl = (v: string) => /^https?:\/\//i.test(v);

/** One row per live attachment message. Deleted messages are not replayed, so their files are not listed. */
export async function* findAttachments(
  source: AsyncIterable<Rec>,
  settings: AttachmentSettings,
): AsyncGenerator<ManifestRow> {
  const { file } = fieldsFrom(settings);
  for await (const r of source) {
    if (r.kind !== 'message' || r.deletedOn) continue;
    const j = parseObject(r.content);
    if (!j || !(file in j)) continue;
    const row: ManifestRow = {
      legacyThreadId: r.legacyThreadId,
      legacyMessageId: r.messageId,
      createdOn: r.createdOn,
      sourceUrl: '',
      sourceBlobName: '',
      targetBlobPath: '',
      status: 'ok',
      mimeType: '',
      sizeBytes: '',
    };
    const value = j[file];
    if (typeof value !== 'string' || !value.trim()) {
      yield { ...row, status: 'empty' };
      continue;
    }
    if (!isUrl(value)) {
      yield { ...row, status: 'not a URL' };
      continue;
    }
    // A SAS token in a message is a credential: never carry it into the manifest.
    const url = value.split('?')[0]!;
    if (!url.startsWith(settings.sourcePrefix)) {
      yield { ...row, sourceUrl: url, status: 'outside source' };
      continue;
    }
    let name: string;
    try {
      name = decodeURIComponent(url.slice(settings.sourcePrefix.length));
    } catch {
      yield { ...row, sourceUrl: url, status: 'bad encoding' };
      continue;
    }
    if (!name) {
      yield { ...row, sourceUrl: url, status: 'empty' };
      continue;
    }
    yield { ...row, sourceUrl: url, sourceBlobName: name, targetBlobPath: settings.targetPrefix + name };
  }
}

/** Keyed by both the old URL and the new path, so a moved message can still gain its type and size. */
export function linksFrom(rows: readonly ManifestRow[]): Links {
  const links: Links = new Map();
  for (const r of rows) {
    if (r.status !== 'ok' || !r.targetBlobPath || !r.sourceUrl) continue;
    const link: Link = { target: r.targetBlobPath };
    if (r.mimeType) link.mimeType = r.mimeType;
    if (/^\d+$/.test(r.sizeBytes)) link.size = Number(r.sizeBytes);
    links.set(r.sourceUrl, link);
    links.set(r.targetBlobPath, link);
  }
  return links;
}

/** Source blob names to hand to azcopy, once each. A copy that is missing or differs stays listed. */
export function filesToCopy(rows: readonly ManifestRow[]): string[] {
  return [...new Set(rows.filter((r) => r.sourceBlobName && r.status !== 'missing at source').map((r) => r.sourceBlobName))];
}

/** Point one message at its moved file, adding the type and size it lacks. Never overwrites either. */
export function relinkContent(
  content: string | null | undefined,
  links: Links,
  fields: Fields = DEFAULT_FIELDS,
): Relinked {
  const j = parseObject(content);
  const value = j?.[fields.file];
  if (!j || typeof value !== 'string') return { state: 'none' };
  const link = links.get(value) ?? (isUrl(value) ? links.get(value.split('?')[0]!) : undefined);
  if (!link) return { state: 'none' };
  const next: Record<string, unknown> = { ...j, [fields.file]: link.target };
  let changed = value !== link.target;
  if ((j[fields.type] === undefined || j[fields.type] === null || j[fields.type] === '') && link.mimeType) {
    next[fields.type] = link.mimeType;
    changed = true;
  }
  if ((j[fields.size] === undefined || j[fields.size] === null) && link.size !== undefined) {
    next[fields.size] = link.size;
    changed = true;
  }
  return changed ? { state: 'change', content: JSON.stringify(next) } : { state: 'done' };
}

/** `relinkContent` over a dump, for `migrate remap`: a replay then sends working links. */
export async function* relinkRecords(
  source: AsyncIterable<Rec>,
  links: Links,
  stats: { relinked: number },
  fields: Fields = DEFAULT_FIELDS,
): AsyncGenerator<Rec> {
  for await (const r of source) {
    if (r.kind === 'message') {
      const res = relinkContent(r.content, links, fields);
      if (res.state === 'change') {
        stats.relinked++;
        yield { ...r, content: res.content };
        continue;
      }
    }
    yield r;
  }
}

const COLUMNS: [keyof ManifestRow, string][] = [
  ['legacyThreadId', 'legacy_thread_id'],
  ['legacyMessageId', 'legacy_message_id'],
  ['createdOn', 'created_on'],
  ['sourceUrl', 'source_url'],
  ['sourceBlobName', 'source_blob_name'],
  ['targetBlobPath', 'target_blob_path'],
  ['status', 'status'],
  ['mimeType', 'mime_type'],
  ['sizeBytes', 'size_bytes'],
];
const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function toCsv(rows: readonly ManifestRow[]): string {
  const lines = [COLUMNS.map(([, h]) => h).join(',')];
  for (const r of rows) lines.push(COLUMNS.map(([k]) => cell(r[k])).join(','));
  return lines.join('\n') + '\n';
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (c !== '\r') field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function parseManifest(text: string): ManifestRow[] {
  const [head, ...body] = parseCsv(text);
  if (head?.join(',') !== COLUMNS.map(([, h]) => h).join(','))
    throw new Error('Not an attachments manifest: the header does not match');
  return body.map((cells) => {
    if (cells.length !== COLUMNS.length) throw new Error('Not an attachments manifest: a row has the wrong number of cells');
    return Object.fromEntries(COLUMNS.map(([k], i) => [k, cells[i]!])) as ManifestRow;
  });
}

const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  txt: 'text/plain',
  csv: 'text/csv',
  xml: 'text/xml',
  json: 'application/json',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** The blob's URL under a container SAS URL, each path segment encoded. */
export function blobUrl(containerSasUrl: string, name: string): string {
  const u = new URL(containerSasUrl);
  const path = u.pathname.replace(/\/+$/, '') + '/' + name.split('/').map(encodeURIComponent).join('/');
  return u.origin + path + u.search;
}

type Fetch = (url: string, init?: { method?: string }) => Promise<Response>;
type Head = { found: boolean; type: string; size: number | undefined; md5: string };
/** The account refused the SAS. Every other file would be refused too, so the check stops. */
class Refused extends Error {}
export type CheckOptions = {
  sourceSasUrl: string;
  targetSasUrl?: string;
  fetch?: Fetch;
  concurrency?: number;
  retryDelayMs?: number;
};
export type CheckReport = {
  checked: number;
  ok: number;
  missingAtSource: number;
  missingAtTarget: number;
  sizeDiffers: number;
  md5Differs: number;
  failed: number;
};

/**
 * HEAD each file at the source, and its copy at the target when a target SAS
 * URL is given. Fills each ok row's real type and size, and marks the rows
 * whose file is missing or whose copy differs. Prints and stores no SAS token.
 * Throws at the first 401 or 403: a refused SAS fails every file the same way.
 */
export async function checkFiles(rows: ManifestRow[], opts: CheckOptions): Promise<CheckReport> {
  const fetcher: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const delay = opts.retryDelayMs ?? 500;
  async function head(url: string, side: 'source' | 'target'): Promise<Head> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetcher(url, { method: 'HEAD' });
        if (res.status === 404) return { found: false, type: '', size: undefined, md5: '' };
        if (res.status === 401 || res.status === 403)
          throw new Refused(`The ${side} account refused the SAS URL (HTTP ${res.status}): check that it allows read and has not expired`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const length = res.headers.get('content-length');
        return {
          found: true,
          type: res.headers.get('content-type') ?? '',
          size: length === null ? undefined : Number(length),
          md5: res.headers.get('content-md5') ?? '',
        };
      } catch (e) {
        if (e instanceof Refused || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, delay * 2 ** attempt));
      }
    }
  }
  const report: CheckReport = { checked: 0, ok: 0, missingAtSource: 0, missingAtTarget: 0, sizeDiffers: 0, md5Differs: 0, failed: 0 };
  const todo = rows.filter((r) => r.status === 'ok' && r.sourceBlobName);
  await pool(todo, opts.concurrency ?? 8, async (r) => {
    report.checked++;
    try {
      const src = await head(blobUrl(opts.sourceSasUrl, r.sourceBlobName), 'source');
      if (!src.found) {
        r.status = 'missing at source';
        report.missingAtSource++;
        return;
      }
      const ext = r.sourceBlobName.includes('.') ? r.sourceBlobName.split('.').pop()!.toLowerCase() : '';
      const vague = !src.type || src.type === 'application/octet-stream';
      r.mimeType = vague ? (TYPES[ext] ?? src.type) : src.type;
      r.sizeBytes = src.size === undefined ? '' : String(src.size);
      if (opts.targetSasUrl) {
        const dst = await head(blobUrl(opts.targetSasUrl, r.targetBlobPath), 'target');
        if (!dst.found) {
          r.status = 'missing at target';
          report.missingAtTarget++;
          return;
        }
        if (src.size !== dst.size) {
          r.status = 'size differs';
          report.sizeDiffers++;
          return;
        }
        if (src.md5 && dst.md5 && src.md5 !== dst.md5) {
          r.status = 'md5 differs';
          report.md5Differs++;
          return;
        }
      }
      report.ok++;
    } catch (e) {
      if (e instanceof Refused) throw e;
      r.status = 'check failed';
      report.failed++;
    }
  });
  return report;
}
