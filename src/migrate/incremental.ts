import type { ReplayLedger } from './state.ts';
import { isReplayable, type Rec } from '../mirror/types.ts';

type Message = Extract<Rec, { kind: 'message' }>;
type Stamp = Pick<Message, 'createdOn' | 'sequenceId' | 'messageId'>;

export function oldestFirst(a: Stamp, b: Stamp): number {
  return (
    Date.parse(a.createdOn) - Date.parse(b.createdOn) ||
    (Number(a.sequenceId) || 0) - (Number(b.sequenceId) || 0)
  );
}

// Only selected threads participate. Absence from a filtered dump says nothing
// about whether an existing thread has shrunk.
export async function indexMessages(source: AsyncIterable<Rec>) {
  const index = new Map<string, Stamp[]>();
  let current: Stamp[] | undefined;
  let id: string | undefined;
  for await (const row of source) {
    if (row.kind === 'thread') {
      id = row.legacyThreadId;
      if (!id || index.has(id)) throw new Error('Missing or duplicate thread in incremental input');
      current = [];
      index.set(id, current);
    } else if (!current || row.legacyThreadId !== id) {
      throw new Error('Incremental input must be grouped by thread');
    } else if (row.kind === 'message' && isReplayable(row)) {
      const { messageId, createdOn, sequenceId } = row;
      if (!messageId) throw new Error('Incremental replay requires source message IDs');
      current.push({ messageId, createdOn, sequenceId });
    }
  }
  for (const rows of index.values()) {
    rows.sort(oldestFirst);
    if (new Set(rows.map((r) => r.messageId)).size !== rows.length)
      throw new Error('Duplicate message ID in thread');
  }
  return index;
}

export function compare(
  index: Map<string, Stamp[]>,
  ledger: ReplayLedger,
  recovered = new Map<string, string[]>(),
) {
  const report = {
    unchanged: 0,
    grown: 0,
    newMessages: 0,
    newThreads: 0,
    prefixMismatches: 0,
    shrunk: 0,
    unverified: 0,
  };
  const resume = new Set<string>();
  for (const [id, rows] of index) {
    const p = ledger.threads.get(id);
    if (!p) {
      report.newThreads++;
      continue;
    }
    const known = recovered.get(id) ?? [...(ledger.sent.get(id) ?? [])];
    // Recovered target IDs may run ahead of an old count: see recover() in apply.
    const verified = known.length >= p.messages;
    const base = verified ? known.length : p.messages;
    if (!verified) report.unverified++;
    if (rows.length < base) report.shrunk++;
    else if (verified && known.some((v, i) => rows[i]?.messageId !== v)) report.prefixMismatches++;
    const sent = new Set(known);
    const delta = verified
      ? rows.filter((r) => !sent.has(r.messageId)).length
      : Math.max(0, rows.length - base);
    if (delta && rows.length > base) {
      report.grown++;
      report.newMessages += delta;
    } else if (
      !delta &&
      rows.length === base &&
      (!verified || known.every((v, i) => v === rows[i]?.messageId))
    )
      report.unchanged++;
    if (delta || !p.done) resume.add(id);
  }
  return { report, resume };
}

export function summary(report: ReturnType<typeof compare>['report']) {
  return (
    'Incremental: ' +
    Object.entries(report)
      .map(([k, v]) => k + '=' + v)
      .join(', ')
  );
}
