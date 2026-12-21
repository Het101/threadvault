import { describe, expect, it, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import type * as LogModule from '../src/log.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Drives the real commander program, the way a user does.
 *
 * Every command lives in src/cli.ts and nothing tested it: the file sat at 0%
 * coverage while the suite was green, and two commands shipped unusable as a
 * result. `migrate rehearse` required two ACS identities that a user had no way
 * to create, and CI never noticed because the only thing it ran against each
 * command was `--help` — which passes whether or not the command works.
 *
 * The rule these tests encode: a command is not "working" because it prints
 * help. It is working when it can be driven to its own success path using only
 * inputs a user can actually obtain.
 */

const RESOURCE = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SYS = `8:acs:${RESOURCE}_11111111-1111-1111-1111-111111111111`;

const out: string[] = [];
const errs: string[] = [];

vi.mock('../src/log.ts', async (orig) => {
  const real = await orig<typeof LogModule>();
  return {
    ...real,
    log: (m: string) => out.push(m),
    logError: (m: string) => errs.push(m),
    logJson: (v: unknown) => out.push(JSON.stringify(v)),
  };
});

/**
 * A Postgres that answers whichever shape doctor asks in.
 *
 * doctor reads the host tables when a threadvault.yml is present and the
 * mirror tables when it is not — so a test that handled only one shape would
 * pass or fail depending on whether the developer running it happens to have a
 * config in their working directory. It handles both, deliberately.
 */
vi.mock('../src/db/pg.ts', () => ({
  connectReadOnly: vi.fn().mockImplementation(() =>
    Promise.resolve({
      query: vi.fn().mockImplementation((sql: string) => {
        if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ reg: 'x' }] });

        // One system identity on this resource, by either route.
        if (sql.includes('threadvault_identities')) {
          return Promise.resolve({ rows: [{ our_user_id: 'sys', acs_id: SYS, is_system: true }] });
        }
        if (sql.includes('AS acs')) {
          return Promise.resolve({ rows: [{ id: 'sys', acs: SYS, sys: true }] });
        }

        // No threads on record either way, while ACS lists one. That is the
        // split brain this test wants reported.
        return Promise.resolve({ rows: [] });
      }),
      end: vi.fn().mockResolvedValue(undefined),
    }),
  ),
  connect: vi.fn(),
  qid: (n: string) => `"${n}"`,
}));
vi.mock('../src/acs/client.ts', () => ({
  probeResource: vi.fn().mockResolvedValue({ host: 'mock.communication.azure.com', guid: RESOURCE }),
  parseEndpoint: () => 'https://mock.communication.azure.com',
  parseEndpointHost: () => 'mock.communication.azure.com',
  connectionStringProblem: () => null,
  createAcs: vi.fn().mockImplementation(() => ({
    endpoint: 'https://mock.communication.azure.com',
    identity: {
      createUser: vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve({ communicationUserId: `8:acs:${RESOURCE}_minted` }),
        ),
      deleteUser: vi.fn().mockResolvedValue(undefined),
    },
    chatFor: vi.fn().mockImplementation(() =>
      Promise.resolve({
        createChatThread: () => Promise.resolve({ chatThread: { id: '19:r@thread.v2' } }),
        deleteChatThread: () => Promise.resolve(),
        listChatThreads: async function* () {
          yield { id: '19:r@thread.v2' };
        },
        getChatThreadClient: () => ({
          getProperties: () =>
            Promise.resolve({ id: '19:r@thread.v2', topic: 'lorem', createdOn: new Date() }),
          addParticipants: () => Promise.resolve(),
          listParticipants: async function* () {
            yield { id: { communicationUserId: SYS } };
            yield { id: { communicationUserId: `8:acs:${RESOURCE}_minted` } };
          },
          sendMessage: (_c: unknown, o?: { metadata?: Record<string, string> }) => {
            lastMetadata = o?.metadata ?? {};
            return Promise.resolve({ id: 'm-1' });
          },
          listMessages: async function* () {
            /* no messages */
          },
          getMessage: () =>
            Promise.resolve({ id: 'm-1', createdOn: new Date(), metadata: lastMetadata }),
        }),
      }),
    ),
  })),
}));

let lastMetadata: Record<string, string> = {};

const { program, isEntrypoint } = await import('../src/cli.ts');

/** Runs the CLI and returns what a user would have seen, plus the exit code. */
async function run(...argv: string[]): Promise<{ out: string; err: string; code: number }> {
  out.length = 0;
  errs.length = 0;
  let code = 0;
  let exited = false;
  // The real process.exit never returns, so the first call is the one that
  // counts. Recording later calls instead would report cli.ts's own catch
  // block swallowing this signal and exiting 2 over the code it meant.
  const exit = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
    if (!exited) {
      exited = true;
      code = c ?? 0;
    }
    throw new ExitSignal();
  }) as never);
  try {
    await program.parseAsync(['node', 'threadvault', ...argv]);
  } catch (e) {
    if (!(e instanceof ExitSignal)) throw e;
  } finally {
    exit.mockRestore();
  }
  return { out: out.join('\n'), err: errs.join('\n'), code };
}

class ExitSignal extends Error {}

const dir = mkdtempSync(join(tmpdir(), 'tv-cli-'));
const dump = join(dir, 'in.jsonl');
writeFileSync(
  dump,
  [
    JSON.stringify({
      kind: 'thread',
      ourThreadId: null,
      legacyThreadId: '19:a@thread.v2',
      topic: 'lorem',
      createdOn: '2022-01-01T00:00:00.000Z',
      createdByAcsId: null,
      deletedOn: null,
      readerAcsId: SYS,
    }),
    JSON.stringify({
      kind: 'message',
      legacyThreadId: '19:a@thread.v2',
      messageId: 'm-1',
      type: 'text',
      sequenceId: '1',
      content: 'lorem',
      senderAcsId: SYS,
      senderDisplayName: null,
      ourSenderUserId: 'u-1',
      createdOn: '2022-01-01T12:00:00.000Z',
      editedOn: null,
      deletedOn: null,
      metadata: null,
    }),
  ].join('\n') + '\n',
  'utf8',
);

const ENV = { ...process.env };
beforeEach(() => {
  process.env.ACS_CONNECTION_STRING = 'endpoint=https://mock.communication.azure.com/;accesskey=k';
  process.env.ACS_EXPECT_RESOURCE = RESOURCE;
  delete process.env.DATABASE_URL;
  lastMetadata = {};
});
afterAll(() => {
  process.env = ENV;
});

describe('every command reaches its own success path', () => {
  // The first test here starts the CLI cold; 12-27 s seen under parallel load.
  it('probe', async () => {
    const r = await run('probe');
    expect(r.code).toBe(0);
    expect(r.out).toContain(RESOURCE);
  }, 60_000);

  /**
   * The regression this whole file exists for. rehearse shipped requiring two
   * ACS identities that a user of a fresh resource had no way to create, so its
   * success path was unreachable. --help passed the entire time.
   */
  it('migrate rehearse, with nothing but --mint', async () => {
    const r = await run('migrate', 'rehearse', '--mint');
    expect(r.code).toBe(0);
    expect(r.out).toContain('all 4 assertions passed');
  });

  it('migrate plan, from a dump on disk', async () => {
    const r = await run('migrate', 'plan', '--from-jsonl', dump);
    expect(r.code).toBe(0);
    expect(r.out).toContain('threads:');
    expect(r.out).toContain('messages carrying our user id');
  });

  it('migrate extract, writing a file', async () => {
    const outPath = join(dir, 'out.jsonl');
    const r = await run('migrate', 'extract', '--out', outPath, '--reader-acs-id', SYS);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Extract complete');
  });

  it('migrate extract --no-bodies says the dump is not replayable', async () => {
    const outPath = join(dir, 'nb.jsonl');
    const r = await run(
      'migrate',
      'extract',
      '--out',
      outPath,
      '--reader-acs-id',
      SYS,
      '--no-bodies',
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain('No message bodies were read');
  });
});

describe('a command that cannot run says why, and exits 2', () => {
  it('rehearse without identities names --mint as the way out', async () => {
    const r = await run('migrate', 'rehearse');
    expect(r.code).toBe(2);
    // Not just "missing options" — it has to say how to satisfy them.
    expect(r.err).toContain('--mint');
  });

  it('rehearse refuses without ACS_EXPECT_RESOURCE, because it writes', async () => {
    delete process.env.ACS_EXPECT_RESOURCE;
    const r = await run('migrate', 'rehearse', '--mint');
    expect(r.code).toBe(2);
    expect(r.err).toContain('ACS_EXPECT_RESOURCE');
  });

  it('extract refuses without a reader identity', async () => {
    const r = await run('migrate', 'extract', '--out', join(dir, 'x.jsonl'));
    expect(r.code).toBe(2);
    expect(r.err).toContain('reader-acs-id');
  });

  it('probe refuses when the connection string is unset', async () => {
    delete process.env.ACS_CONNECTION_STRING;
    const r = await run('probe');
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/ACS_CONNECTION_STRING/);
  });

  it('doctor will not call a scan it never ran clean', async () => {
    // No DATABASE_URL and no host config, so no identity can be resolved.
    const r = await run('doctor');
    expect(r.code).toBe(2);
    expect(r.err).toContain('inconclusive');
  });

  // The guard above told the user to pass --no-acs, and --no-acs skipped the
  // guard. With no database either, doctor read nothing and still printed four
  // checks as ok and one finding about a users table it never opened. Found by
  // running the published package the way a reader of the docs would.
  it('doctor will not report on --no-acs with nothing to read', async () => {
    delete process.env.DATABASE_URL;
    process.env.ACS_EXPECT_RESOURCE = RESOURCE;
    const r = await run('doctor', '--no-acs');
    expect(r.code).toBe(2);
    expect(r.err).toContain('inconclusive');
    // The report must not have been printed at all.
    expect(r.out).not.toContain('stale-identities');
    expect(r.out).not.toContain('missing-system-identity');
  });

  // --map-from-db checks coverage over the whole source before writing, which
  // needs to read it twice. A live walk cannot be replayed cheaply, and doing
  // the check as it streams would discover the problem after the write.
  it('will not map from the database against a live walk', async () => {
    const r = await run('mirror', 'backfill', '--map-from-db');
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/needs a file rather than a live walk/);
    expect(r.err).toMatch(/migrate extract/);
  });

  it('will not map from a database it has no url for', async () => {
    delete process.env.DATABASE_URL;
    const dir = mkdtempSync(join(tmpdir(), 'tv-map-'));
    const dump = join(dir, 'd.jsonl');
    writeFileSync(dump, '');

    const r = await run('mirror', 'backfill', '--from-jsonl', dump, '--map-from-db');

    expect(r.code).toBe(2);
    expect(r.err).toMatch(/DATABASE_URL is not set/);
  });

  // A JSONL source that yielded nothing reported three zeros and exited 0.
  // With --commit that reads as a mirror populated successfully, when the path
  // was wrong or the extract never finished writing. Same shape as the empty
  // dump `migrate plan` accepted.
  it('will not call a backfill that read no records complete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-empty-'));
    const empty = join(dir, 'empty.jsonl');
    writeFileSync(empty, '');

    const r = await run('mirror', 'backfill', '--from-jsonl', empty);

    expect(r.code).toBe(2);
    expect(r.err).toMatch(/No records read/);
    expect(r.err).toMatch(/not a completed backfill/);
  });

  // README: "0 clean, 1 findings or a mismatch, 2 could not run. Safe to gate a
  // deploy on." Commander exits 1 for its own usage errors, so `migrate verify`
  // with a forgotten --state returned 1, which a cutover gate reads as "the
  // estate does not match" rather than "the command never ran". Six of the
  // eight commands refused with 2 and these two did not.
  it('exits 2 for a usage error, not 1, which means findings', async () => {
    const cases = [
      ['migrate', 'extract'], // missing --out
      ['migrate', 'verify'], // missing --state
      ['notacommand'],
    ];
    for (const argv of cases) {
      const r = await run(...argv);
      expect(r.code, argv.join(' ')).toBe(2);
    }
  });

  it('tells you how to satisfy the variables it refuses without', async () => {
    delete process.env.ACS_CONNECTION_STRING;
    const r = await run('doctor');
    expect(r.code).toBe(2);
    // An error naming a variable without saying where the value comes from is
    // where a first-time reader of the docs stops.
    expect(r.err).toMatch(/Azure portal/);
    expect(r.err).toMatch(/quote it/i);
    // log.ts redacts everything after the access-key token, so help text that
    // contains one redacts itself into an example nobody can follow.
    expect(r.err).not.toContain('[redacted]');
  });
});

/**
 * doctor end to end: database in, ACS walked, report out. The remediation
 * section was added after the last run against a real resource, so this is what
 * stands in for that run — it drives the whole command rather than the
 * formatter alone.
 */
describe('doctor produces a full report', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
  });

  it('reports the split brain it found, and what to do about it', async () => {
    const r = await run('doctor');

    expect(r.code).toBe(1);
    expect(r.out).toContain('[5] split-brain-threads');
    expect(r.out).toContain('has no matching database row');

    // The half that was missing until now.
    expect(r.out).toContain('What to do');
    expect(r.out).toContain('acs-thread-not-in-db');
    expect(r.out).toMatch(/means .*database has no row/s);
    expect(r.out).toMatch(/check .*Re-run doctor/s);
  });

  it('states the scope, so a check reading ok can be believed', async () => {
    const r = await run('doctor');
    expect(r.out).toMatch(/walked\s+1 ACS thread/);
    expect(r.out).toMatch(/against\s+1 identit/);
  });

  it('gives --json the same advice a person gets', async () => {
    const r = await run('doctor', '--json');
    const report = JSON.parse(r.out) as {
      advice: { kind: string; means: string; action: string; verify: string }[];
      scope: { acsThreads: number };
    };
    expect(report.advice.map((a) => a.kind)).toContain('acs-thread-not-in-db');
    expect(report.advice[0]?.action.length).toBeGreaterThan(40);
    expect(report.scope.acsThreads).toBe(1);
  });
});

describe('attachments, end to end on disk', () => {
  const adir = mkdtempSync(join(tmpdir(), 'tv-att-cli-'));
  const adump = join(adir, 'dump.jsonl');
  const cfg = join(adir, 'threadvault.yml');
  const manifest = join(adir, 'attachments.csv');
  const files = join(adir, 'files.txt');
  const link = JSON.stringify({ displayFileName: 'lorem.pdf', azureFileName: 'https://oldacct.blob.core.windows.net/files/lorem%20ipsum.pdf' });
  writeFileSync(
    adump,
    [
      { kind: 'thread', ourThreadId: null, legacyThreadId: '19:a@thread.v2', topic: 'lorem', createdOn: null, createdByAcsId: null, deletedOn: null, readerAcsId: SYS },
      { kind: 'message', legacyThreadId: '19:a@thread.v2', messageId: 'm-1', type: 'text', sequenceId: '1', content: link, senderAcsId: SYS, senderDisplayName: null, ourSenderUserId: null, createdOn: '2022-01-01T12:00:00.000Z', editedOn: null, deletedOn: null, metadata: null },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  writeFileSync(cfg, 'remap: {}\nattachments:\n  sourcePrefix: https://oldacct.blob.core.windows.net/files/\n  targetPrefix: moved/\n');

  it('migrate attachments writes the manifest and the list of files to copy', async () => {
    const r = await run('migrate', 'attachments', '--from-jsonl', adump, '--out', manifest, '--files', files, '--config', cfg);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(readFileSync(files, 'utf8')).toBe('lorem ipsum.pdf\n');
    expect(readFileSync(manifest, 'utf8')).toContain('moved/lorem ipsum.pdf');
    expect(r.out).toContain('"ok":1');
  });

  it('migrate remap --attachments hands the replay working links', async () => {
    const out = join(adir, 'remapped.jsonl');
    const r = await run('migrate', 'remap', '--from-jsonl', adump, '--out', out, '--state', join(adir, 'remap-ledger.jsonl'), '--config', cfg, '--attachments', manifest, '--commit');
    expect(r.err).toBe('');
    expect(readFileSync(out, 'utf8')).toContain('moved/lorem ipsum.pdf');
    expect(r.out).toMatch(/relinked 1/i);
  });

  it('migrate relink counts what it would change, without writing', async () => {
    const { ReplayLedger } = await import('../src/migrate/state.ts');
    const state = join(adir, 'ledger.jsonl');
    const l = ReplayLedger.open(state);
    l.recordThread('19:a@thread.v2', { target: '19:r@thread.v2', done: true, messages: 1 }, ['m-1']);
    l.close();
    const r = await run('migrate', 'relink', '--attachments', manifest, '--state', state, '--reader-acs-id', SYS, '--config', cfg);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toContain('"threads":1');
  });

  it('migrate relink-previews counts the previews it would change, without writing', async () => {
    const pg = await import('../src/db/pg.ts');
    const statements: string[] = [];
    vi.mocked(pg.connect).mockResolvedValue({
      query: (sql: string) => {
        statements.push(sql.split(' ')[0]!);
        return Promise.resolve(sql.startsWith('SELECT') ? { rows: [{ v: link, n: 2 }], rowCount: 1 } : { rows: [], rowCount: 0 });
      },
      end: () => Promise.resolve(),
    } as never);
    process.env.DATABASE_URL = 'postgres://mock/db';
    const r = await run('migrate', 'relink-previews', '--attachments', manifest, '--preview', 'ChatThread.lastMessage', '--config', cfg);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.out).toContain('"rows":2');
    expect(statements).not.toContain('UPDATE');
  });
});

describe('the resource guard holds at the CLI boundary', () => {
  it('probe warns and exits 1 when the target is not the expected resource', async () => {
    process.env.ACS_EXPECT_RESOURCE = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    const r = await run('probe');
    expect(r.code).toBe(1);
    expect(r.out + r.err).toMatch(/ffffffff-ffff-ffff-ffff-ffffffffffff/);
  });

  it('rehearse will not write to a resource that is not the expected one', async () => {
    process.env.ACS_EXPECT_RESOURCE = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    const r = await run('migrate', 'rehearse', '--mint');
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/mismatch/i);
  });
});

describe('isEntrypoint', () => {
  it('runs when started through a symlink, as npm does on Linux and macOS', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tv-entry-'));
    const real = join(dir, 'cli.js');
    writeFileSync(real, '');
    const url = pathToFileURL(real).href;
    expect(isEntrypoint(real, url)).toBe(true);
    expect(isEntrypoint(join(dir, 'other.js'), url)).toBe(false);
    expect(isEntrypoint(undefined, url)).toBe(false);
    try {
      symlinkSync(real, join(dir, 'threadvault'));
    } catch {
      return; // Windows without symlink rights; CI runs Linux
    }
    expect(isEntrypoint(join(dir, 'threadvault'), url)).toBe(true);
  });
});
