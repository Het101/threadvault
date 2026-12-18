import { readFileSync } from 'node:fs';
import { belongsToResource } from '../acs/identity.ts';
import type { Rec } from '../mirror/types.ts';
import type { ReplayLedger } from './state.ts';

export type Rules = {
  mapQuery?: string;
  mapTsv?: string;
  systemQuery?: string;
  seedQuery?: string;
  foldIds?: string[];
  foldDisplayName?: string;
  dropIds?: string[];
  ensureSystem?: boolean;
  ensureQuery?: string;
};
type Row = { acs?: string; key?: string; thread?: string };
type Options = {
  source: AsyncIterable<Rec>;
  config: Rules;
  ledger: ReplayLedger;
  guid: string;
  seed: boolean;
  query: (sql: string) => Promise<Row[]>;
};

function required(value?: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing remap column or identifier');
  return value.trim();
}

export async function* prepare({
  source,
  config: c,
  ledger,
  guid,
  seed,
  query,
}: Options): AsyncGenerator<Rec> {
  if (c.mapQuery && c.mapTsv) throw new Error('Choose mapQuery or mapTsv');
  const mapping = new Map<string, string>();
  const drop = new Set(c.dropIds);
  const fold = new Set(c.foldIds);
  const ensure = new Map<string, Set<string>>();
  const seeds = new Map<string, string>();
  const add = (map: Map<string, string>, k: string, v: string) => {
    if (map.has(k) && map.get(k) !== v) throw new Error('Conflicting remap targets');
    map.set(k, v);
  };
  const put = (row: Row) => {
    const id = required(row.acs);
    if (!belongsToResource(id, guid)) throw new Error('Seed does not belong to ACS_EXPECT_RESOURCE');
    add(seeds, required(row.key), id);
  };
  const rows: Row[] = c.mapQuery
    ? await query(c.mapQuery)
    : c.mapTsv
      ? readFileSync(c.mapTsv, 'utf8')
          .split(/\r?\n/)
          .filter((s) => s.trim())
          .map((line) => {
            const [acs, key, ...extra] = line.split('\t');
            if (extra.length) throw new Error('Expected two TSV columns');
            return { acs, key };
          })
      : [];
  for (const row of rows) add(mapping, required(row.acs), required(row.key));
  let system: string | undefined;
  if (c.systemQuery) {
    const result = await query(c.systemQuery);
    if (result.length !== 1) throw new Error('Expected exactly one system identity');
    put(result[0]!);
    system = required(result[0]!.key);
  }
  if ((fold.size || c.foldDisplayName || c.ensureSystem) && !system)
    throw new Error('systemQuery required');
  if (c.ensureQuery)
    for (const row of await query(c.ensureQuery)) {
      const id = required(row.thread);
      const keys = ensure.get(id) ?? new Set<string>();
      keys.add(required(row.key));
      ensure.set(id, keys);
    }
  if (seed) {
    if (!c.seedQuery) throw new Error('--seed-from-db requires seedQuery');
    for (const row of await query(c.seedQuery)) put(row);
  }
  for (const [k, v] of seeds)
    if (ledger.identities.has(k) && ledger.identities.get(k) !== v)
      throw new Error('Seed conflicts with existing ledger');
  for (const [k, v] of seeds) if (!ledger.identities.has(k)) ledger.recordIdentity(k, v);
  const systemAcs = system ? seeds.get(system) : undefined;

  // Limit display-name matching to the current thread. A drop rule never discards a message.
  let group: Rec[] = [];
  function* remap(): Generator<Rec> {
    const header = group[0];
    if (!header) return;
    if (header.kind !== 'thread') throw new Error('Remap requires grouped input');
    const legacyThreadId = header.legacyThreadId;
    const aliases = new Set<string>();
    if (c.foldDisplayName)
      for (const r of group) {
        if (r.kind === 'participant' && r.displayName === c.foldDisplayName) aliases.add(r.acsId);
      }
    const keyFor = (id: string | null, current: string | null) =>
      id ? (aliases.has(id) || fold.has(id) ? system! : (mapping.get(id) ?? current)) : current;
    const included = new Set<string>();
    const keys = ensure.get(legacyThreadId) ?? new Set<string>();
    if (c.ensureSystem && system) keys.add(system);
    yield header;
    for (const r of group)
      if (r.kind === 'participant' && !drop.has(r.acsId)) {
        const key = keyFor(r.acsId, r.ourUserId);
        if (included.has(key ?? r.acsId)) continue;
        included.add(key ?? r.acsId);
        yield { ...r, ourUserId: key, ...(keys.has(key ?? r.acsId) ? { ensured: true as const } : {}) };
      }
    for (const key of keys)
      if (!included.has(key))
        yield {
          kind: 'participant',
          legacyThreadId,
          ensured: true,
          ourUserId: key,
          acsId: seeds.get(key) ?? '',
          displayName: null,
        };
    for (const r of group)
      if (r.kind !== 'message') continue;
      else if (r.senderAcsId && (aliases.has(r.senderAcsId) || fold.has(r.senderAcsId))) {
        // A folded author is sent as the system identity with no host author, as
        // before 0.14. Recording a host author here would hide them from
        // sender-mapped-after-replay and reattribute once they are mapped later.
        // An identity the ledger already gave this id is kept.
        if (systemAcs && !ledger.identities.has(r.senderAcsId))
          ledger.recordIdentity(r.senderAcsId, systemAcs);
        yield { ...r, ourSenderUserId: null };
      } else yield { ...r, ourSenderUserId: keyFor(r.senderAcsId, r.ourSenderUserId) };
  }
  for await (const row of source) {
    if (row.kind === 'thread') {
      yield* remap();
      group = [];
    } else if (row.legacyThreadId !== group[0]?.legacyThreadId)
      throw new Error('Remap requires grouped input');
    group.push(row);
  }
  yield* remap();
}
