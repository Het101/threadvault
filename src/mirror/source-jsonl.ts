import { createGunzip } from 'node:zlib';
import { createReadStream } from 'node:fs';
import { logError } from '../log.ts';
import { parseRec, type Rec } from './types.ts';

/**
 * Lines split on `\n` only, with a trailing `\r` dropped.
 *
 * Not `readline`: it also breaks on U+2028 and U+2029, which JSON.stringify
 * leaves unescaped inside strings. Chat text carries them (phones, pasted
 * documents), and on a real estate 508 messages came back as fragments that
 * the replay skipped as unparseable.
 */
async function* jsonlLines(path: string): AsyncGenerator<string> {
  let rest = '';
  const file = createReadStream(path);
  const input = path.endsWith('.gz') ? file.pipe(createGunzip()) : file;
  if (input !== file) file.on('error', (err) => input.destroy(err));
  input.setEncoding('utf8');
  try {
    for await (const chunk of input as AsyncIterable<string>) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop() ?? '';
      for (const p of parts) yield p.endsWith('\r') ? p.slice(0, -1) : p;
    }
  } finally {
    file.destroy();
  }
  if (rest) yield rest.endsWith('\r') ? rest.slice(0, -1) : rest;
}

/**
 * Stream a JSONL extract. A malformed line is reported by line number and
 * skipped — one bad byte must not abort a multi-hour replay, and the line
 * number must never be a line body (PHI).
 */
export async function* sourceJsonlFile(path: string, strict = false): AsyncIterable<Rec> {
  let lineNo = 0;
  let skipped = 0;
  try {
    for await (const line of jsonlLines(path)) {
      lineNo++;
      if (!line.trim()) continue;
      const rec = parseRec(line);
      if (!rec) {
        if (strict) throw new Error('Invalid extract record at line ' + lineNo);
        skipped++;
        logError(`${path}: skipping unparseable line ${lineNo}`);
        continue;
      }
      yield rec;
    }
  } catch (e) {
    // A mistyped path is the most likely first-run mistake. Saying so beats
    // surfacing Node's raw ENOENT with an absolute path in it.
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error(`extract not found: ${path}`, { cause: e });
    if (code === 'EISDIR') throw new Error(`not a file: ${path}`, { cause: e });
    throw e;
  }
  if (skipped) logError(`${path}: ${skipped} line(s) skipped — the replay is incomplete`);
}
