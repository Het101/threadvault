import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { Rec } from './types.ts';

/**
 * Write a record stream to a JSONL file. The file IS the backup, so records
 * are written verbatim — mind the output path, it holds PHI.
 *
 * Truncates: appending to an existing dump silently doubles it, and a doubled
 * dump replays every message twice. One stream, not one appendFile per record —
 * an open/close syscall pair per message does not survive a real estate.
 */
export async function sinkJsonl(stream: AsyncIterable<Rec>, path: string): Promise<void> {
  const out = createWriteStream(path, { flags: 'w', mode: 0o600 });
  async function* lines() {
    for await (const rec of stream) yield JSON.stringify(rec) + '\n';
  }
  if (path.endsWith('.gz')) await pipeline(lines(), createGzip(), out);
  else await pipeline(lines(), out);
}
