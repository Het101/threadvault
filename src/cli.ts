import { config as loadDotenv } from 'dotenv';
import { Command } from 'commander';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { gunzipSync } from 'node:zlib';
function readList(file: string) {
  const bytes = readFileSync(file);
  return (file.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8');
}
function threadList(file?: string) {
  if (!file) return undefined;
  const ids = readList(file)
    .split('\n')
    .map((v) => v.trim())
    .filter(Boolean);
  if (!ids.length) throw new Error('Thread list is empty');
  return [...new Set(ids)];
}

// The version was a literal in the .version() call below and drifted from
// package.json at the v0.10.1 release: CI caught the built binary printing
// 0.10.0. Bumping the literal would have fixed that release and guaranteed the
// next one. '../package.json' is correct from both places this file runs from:
// dist/cli.js in the published package, and src/cli.ts under tsx.
const { version: VERSION } = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

// `quiet` because dotenv 17 started announcing itself on every load. This is a
// CLI whose output is read by people mid-incident and, with --json, by other
// programs; it does not get to add a line of its own. Called here rather than
// via `dotenv/config` only because the side-effect import takes no options —
// every env read in this file happens inside an action handler, well after it.
loadDotenv({ quiet: true });
import { log, logError, logJson } from './log.ts';
import type { PgClient } from './db/pg.ts';
import type { TwilioAuth } from './twilio/client.ts';
import type { DoctorInputs } from './doctor/checks.ts';
import type { Rec } from './mirror/types.ts';
import type { ReplayLedger as ReplayLedgerType } from './migrate/state.ts';

/**
 * Everything below loads on use, not on start.
 *
 * The Azure SDK costs about 850ms to import and pg another 120, and a static
 * import chain made every invocation pay for both — `--help`, `--version` and
 * `migrate plan --from-jsonl`, none of which touch a network. Measured before
 * this change: --help 540ms, plan 818ms.
 *
 * Only the module a command actually reaches is imported. `import type` above
 * is erased at build time and costs nothing.
 */
const lazy = {
  config: () => import('./config.ts'),
  acsClient: () => import('./acs/client.ts'),
  identity: () => import('./acs/identity.ts'),
  pg: () => import('./db/pg.ts'),
  schema: () => import('./db/schema.ts'),
  checks: () => import('./doctor/checks.ts'),
  report: () => import('./doctor/report.ts'),
  baseline: () => import('./doctor/baseline.ts'),
  scan: () => import('./doctor/scan.ts'),
  backfill: () => import('./mirror/backfill.ts'),
  twilioClient: () => import('./twilio/client.ts'),
  sourceJsonl: () => import('./mirror/source-jsonl.ts'),
  remap: () => import('./mirror/remap.ts'),
  sourcePostgres: () => import('./mirror/source-postgres.ts'),
  rehearse: () => import('./migrate/rehearse.ts'),
  apply: () => import('./migrate/apply.ts'),
  extract: () => import('./migrate/extract.ts'),
  plan: () => import('./migrate/plan.ts'),
  verify: () => import('./migrate/verify.ts'),
  state: () => import('./migrate/state.ts'),
  writeback: () => import('./migrate/writeback.ts'),
};

/** The two env readers are needed by nearly every action; keep them terse. */
const acsConnectionString = async () => (await lazy.config()).acsConnectionString();
const acsExpectResource = async () => (await lazy.config()).acsExpectResource();

const program = new Command();

// README sells the exit codes as safe to gate a deploy on: 0 clean, 1 findings
// or a mismatch, 2 could not run. Commander exits 1 for its own usage errors,
// so `migrate verify` with a forgotten --state returned 1, which a cutover gate
// reads as "the estate does not match" rather than "the command never ran".
// A usage error is the could-not-run case. Set before any .command() call, so
// subcommands inherit it.
// Commander already separates the two: requested help and --version carry
// exitCode 0, while a usage error carries 1 (including `commander.help`, which
// is help printed *because* no command was given). So trust its exitCode rather
// than matching on err.code, which reads backwards.
program.exitOverride((err) => {
  process.exit(err.exitCode === 1 ? 2 : err.exitCode);
});

program
  .name('threadvault')
  .description('Mirror Azure Communication Services chat into Postgres so the ACS resource is disposable.')
  .version(VERSION);

program
  .command('probe')
  .description('Mint a throwaway identity to learn the resource GUID. Prints host + GUID, never the key.')
  .action(async () => {
    const cs = await acsConnectionString();
    if (!cs) {
      logError('ACS_CONNECTION_STRING (or ACS_NEW_CONNECTION_STRING) is not set');
      process.exit(2);
    }
    const { probeResource } = await lazy.acsClient();
    const r = await probeResource(cs);
    log(`${(r.host || '-').padEnd(68)}  ${(r.guid || '-').padEnd(38)}  ${r.error ? r.error : 'ok'}`);

    // Whether the probe worked is decided before anything is compared. This
    // used to be the last branch, so a failed probe with ACS_EXPECT_RESOURCE
    // unset printed "Target resource GUID is ?" and exited 0 — reporting
    // success for a command that had learned nothing.
    const { isKnownGuid } = await lazy.identity();
    if (!isKnownGuid(r.guid)) {
      logError('INCONCLUSIVE: could not read the resource GUID — fix the error above before trusting any of this');
      process.exit(2);
    }

    const expect = await acsExpectResource();
    if (!expect) {
      log(`note: ACS_EXPECT_RESOURCE unset. Target resource GUID is ${r.guid}`);
      log(`      export ACS_EXPECT_RESOURCE=${r.guid}`);
    } else if (r.guid === expect) {
      log('ok: connection string matches ACS_EXPECT_RESOURCE');
    } else {
      logError(`WARNING: connection string is ${r.guid}, expected ${expect}`);
      process.exit(1);
    }
  });

program
  .command('doctor')
  .description('Read-only audit. Finds stale identities, system-only threads, misattributed messages, missing system identity, split-brain threads.')
  .option('--json', 'print the report as JSON')
  .option('--config <path>', 'path to threadvault.yml')
  .option('--no-acs', 'skip the ACS walk (database checks only)')
  .option('--baseline <path>', 'compare against the last run and report what changed; exits 1 only on new findings')
  .option('--concurrency <n>', 'ACS listing concurrency', '4')
  .action(async (opts: { json?: boolean; config?: string; acs?: boolean; concurrency?: string; baseline?: string }) => {
    const wantJson = !!opts.json;
    const walkAcs = opts.acs !== false;
    const concurrency = Math.max(1, Number(opts.concurrency ?? 4));
    try {
      const cfg = (await lazy.config()).loadConfig(opts.config);
      const cs = await acsConnectionString();
      const dbUrl = process.env.DATABASE_URL;


      let resourceGuid = await acsExpectResource();
      let host = '(unknown)';
      if (walkAcs) {
        if (!cs) {
          logError(
            // No literal access-key token in here: log.ts redacts everything
            // after it, which mangled this very example into an unusable line.
            'ACS_CONNECTION_STRING is not set.\n' +
              '  Azure portal > your Communication Services resource > Keys > Connection string.\n' +
              '  Copy the whole value, key included, and quote it:\n' +
              "    export ACS_CONNECTION_STRING='endpoint=https://<name>.communication.azure.com/;...'\n" +
              "  Unquoted, the shell ends the command at the ';' and the key is silently dropped.\n" +
              '  No ACS access? threadvault doctor --no-acs, with DATABASE_URL and ACS_EXPECT_RESOURCE set.',
          );
          process.exit(2);
        }
        const { probeResource } = await lazy.acsClient();
        const probe = await probeResource(cs);
        host = probe.host;
        const { isKnownGuid } = await lazy.identity();
        if (!isKnownGuid(probe.guid)) {
          logError(`could not probe ACS: ${probe.error ?? 'unknown error'}`);
          process.exit(2);
        }
        if (resourceGuid && probe.guid !== resourceGuid) {
          logError(`ACS_EXPECT_RESOURCE is ${resourceGuid}, connection string is ${probe.guid}`);
          process.exit(2);
        }
        resourceGuid = probe.guid!;
      } else if (!resourceGuid) {
        logError(
          'ACS_EXPECT_RESOURCE is required with --no-acs: the resource GUID stored identities are ' +
            'compared against.\n' +
            '  It is the GUID in an ACS id you already store: 8:acs:<GUID>_<user>.\n' +
            '  With ACS access instead: threadvault probe.',
        );
        process.exit(2);
      }

      let users: DoctorInputs['users'] = [];
      let threads: DoctorInputs['threads'] = [];
      if (dbUrl) {
        const { connectReadOnly } = await lazy.pg();
        const db = await connectReadOnly(dbUrl);
        try {
          if (cfg.host) {
            const { loadHostUsers, loadHostThreads } = await lazy.checks();
            users = await loadHostUsers(db, cfg.host);
            threads = await loadHostThreads(db, cfg.host);
          } else {
            const { loadMirrorUsers, loadMirrorThreads } = await lazy.checks();
            users = await loadMirrorUsers(db, resourceGuid);
            threads = await loadMirrorThreads(db);
          }
        } finally {
          await db.end().catch(() => undefined);
        }
      } else if (!wantJson) {
        log('note: DATABASE_URL unset, so doctor sees only what ACS lists, not host identities');
      }

      let acsParticipants: DoctorInputs['acsParticipants'] = new Map();
      let acsMessages: DoctorInputs['acsMessages'] = [];
      let acsThreadIds = new Set<string>();
      let acsScanned = false;
      let readerAcsId: string | null = null;
      let unreadable = 0;
      if (walkAcs && cs) {
        const { scanAcs } = await lazy.scan();
        const scan = await scanAcs({
          connectionString: cs,
          users,
          knownThreadIds: threads.map((t) => t.externalId).filter((id): id is string => !!id),
          resourceGuid,
          concurrency,
        });
        acsParticipants = scan.acsParticipants;
        acsMessages = scan.acsMessages;
        acsThreadIds = scan.acsThreadIds;
        readerAcsId = scan.readerAcsId;
        unreadable = scan.unreadable;
        // Only true if a usable identity actually walked the resource. This
        // was set unconditionally, so a scan that found no reader at all still
        // counted as "I looked" — and check 5 then reported every thread in the
        // database as missing from ACS, having never asked.
        acsScanned = scan.readerAcsId !== null;

        if (!acsScanned) {
          logError(
            'No usable ACS identity: every identity on record belongs to another resource, or ' +
              'none is recorded yet. Nothing on ACS was read, so this run is inconclusive rather ' +
              'than clean. Point threadvault.yml at your own tables, or pass --no-acs with ' +
              'DATABASE_URL set to audit the database alone.',
          );
          process.exit(2);
        }
      }

      // The ACS path refuses to report on a scan that never ran. --no-acs was
      // the escape hatch that guard offered, and it skipped the guard: with no
      // database either, doctor read nothing at all and still printed four
      // checks as ok, plus a finding about a users table it never opened. A run
      // that read no source is inconclusive whichever source was skipped.
      // Reaching here with !acsScanned means --no-acs, since the walk exits above.
      if (!acsScanned && users.length === 0 && threads.length === 0) {
        logError(
          '--no-acs skipped the ACS walk and the database supplied no identities or threads, so ' +
            'nothing was read. This run is inconclusive rather than clean. Set DATABASE_URL, check ' +
            'that threadvault.yml points at your tables, or drop --no-acs.',
        );
        process.exit(2);
      }

      const { runChecks } = await lazy.checks();
      const findings = runChecks({
        resourceGuid,
        users,
        threads,
        acsParticipants,
        acsMessages,
        acsThreadIds,
        acsScanned,
      });
      const { buildReport, formatReport, exitCode } = await lazy.report();
      const report = buildReport(resourceGuid, host, findings, {
        readerAcsId,
        acsThreads: acsThreadIds.size,
        acsMessages: acsMessages.length,
        identities: users.length,
        dbThreads: threads.length,
        unreadable,
      });
      // A scheduled run that reports the same estate every night stops being
      // read. With a baseline it reports what changed, and exits 1 only when
      // something is new - so cron is quiet until it should not be.
      let drift;
      if (opts.baseline) {
        const bl = await lazy.baseline();
        const previous = bl.readBaseline(opts.baseline);
        const mismatch = bl.baselineMismatch(previous, resourceGuid);
        if (mismatch) {
          logError(mismatch);
          process.exit(2);
        }
        drift = bl.diffAgainst(previous, findings);
        bl.writeBaseline(opts.baseline, resourceGuid, findings);
      }

      if (wantJson) {
        logJson(drift ? { ...report, drift } : report);
      } else {
        log(formatReport(report));
        if (drift) {
          const { driftLines } = await lazy.baseline();
          log('');
          log(driftLines(drift).join('\n'));
        }
      }

      // Without a baseline: 0 clean, 1 findings. With one: 1 means new, because
      // a finding you already decided to live with is not a reason to wake up.
      if (drift) process.exit(drift.added.length > 0 ? 1 : 0);
      process.exit(exitCode(report, false));
    } catch (e) {
      logError(e instanceof Error ? e.message : String(e));
      process.exit(2);
    }
  });

const mirror = program.command('mirror').description('ACS → Postgres. Makes the ACS resource disposable.');
mirror
  .command('backfill')
  .description('Walk ACS or Twilio (or a JSONL extract) and upsert into threadvault_* tables.')
  .option('--from-jsonl <path>', 'read from a JSONL file instead of ACS')
  .option('--from-twilio', 'read Twilio Conversations instead of ACS (TWILIO_* env)')
  .option('--to-jsonl <path>', 'write to a JSONL file instead of Postgres')
  .option('--reader-acs-id <id>', 'the ACS identity to perform the ACS read as')
  .option('--concurrency <n>', 'threads walked at once (messages stay serial)', '4')
  .option('--commit', 'must be passed to write to Postgres (otherwise dry-run)')
  .option('--config <path>', 'path to threadvault.yml, for --map-from-db')
  .option(
    '--map-from-db',
    'fill our user ids from your users table via threadvault.yml, and refuse if any ACS id is unaccounted for',
  )
  .option('--allow-unmapped', 'with --map-from-db, accept derived stand-ins for the ids it could not resolve')
  .action(async (opts: { fromJsonl?: string; fromTwilio?: boolean; toJsonl?: string; readerAcsId?: string; concurrency?: string; commit?: boolean; config?: string; mapFromDb?: boolean; allowUnmapped?: boolean }) => {
    try {
      const cs = await acsConnectionString();
      const dbUrl = process.env.DATABASE_URL;

      // Twilio needs no resource guard: its credentials name one account and
      // this only reads. The ACS guard exists because an ACS identity is
      // scoped to a resource and writing to the wrong one is unrecoverable.
      let twilio: TwilioAuth | undefined;
      if (opts.fromTwilio) {
        const { twilioAuth } = await lazy.config();
        const { authProblem } = await lazy.twilioClient();
        const auth = twilioAuth();
        const problem = authProblem(auth ?? {});
        if (!auth || problem) {
          logError(problem ?? 'Twilio credentials are not set');
          process.exit(2);
        }
        twilio = auth;
      }

      // Resolve who these ACS ids belong to before anything is written.
      //
      // The check runs over the whole source first, and refuses, because a
      // partially mapped write cannot be undone by re-running:
      // threadvault_identities is keyed (our_user_id, resource_guid), so a row
      // written under a derived stand-in and the same person's row under their
      // real id are two rows, not one row corrected.
      let identityMap: Map<string, string> | undefined;
      if (opts.mapFromDb) {
        if (!opts.fromJsonl) {
          logError(
            '--map-from-db reads the source twice, to check coverage before writing, so it ' +
              'needs a file rather than a live walk. Run `migrate extract --out dump.jsonl` ' +
              'first, then backfill --from-jsonl dump.jsonl --map-from-db.',
          );
          process.exit(2);
        }
        if (!dbUrl) {
          logError('DATABASE_URL is not set, and --map-from-db reads your users table.');
          process.exit(2);
        }
        const cfgForMap = (await lazy.config()).loadConfig(opts.config);
        if (!cfgForMap.host) {
          logError(
            '--map-from-db needs a threadvault.yml describing your users table: usersTable, ' +
              'usersIdColumn, usersAcsIdColumn. If the ACS id lives somewhere other than a ' +
              'column on users, point usersTable at a view that joins it.',
          );
          process.exit(2);
        }

        const { connectReadOnly } = await lazy.pg();
        const { loadHostUsers } = await lazy.checks();
        const { buildIdentityMap, measureCoverage, coverageLines } = await lazy.remap();
        const { sourceJsonlFile } = await lazy.sourceJsonl();

        const readDb = await connectReadOnly(dbUrl);
        let hostUsers;
        try {
          hostUsers = await loadHostUsers(readDb, cfgForMap.host);
        } finally {
          await readDb.end().catch(() => undefined);
        }

        const built = buildIdentityMap(hostUsers);
        const coverage = await measureCoverage(sourceJsonlFile(opts.fromJsonl), built.map);
        log(coverageLines(coverage, built.duplicates).join('\n'));

        if (coverage.unresolved.length && !opts.allowUnmapped) {
          logError(
            `${coverage.unresolved.length} ACS id(s) in the dump have no row in your users ` +
              'table, so nothing was written. Replaying them attributes those messages to ' +
              'people who match no row and never will, and the ACS ids that could identify ' +
              'them die with the resource. Fix the mapping and re-run, or pass ' +
              '--allow-unmapped to accept derived stand-ins for exactly these.',
          );
          for (const acsId of coverage.unresolved.slice(0, 10)) logError(`  ${acsId}`);
          if (coverage.unresolved.length > 10) {
            logError(`  ... and ${coverage.unresolved.length - 10} more`);
          }
          process.exit(2);
        }
        identityMap = built.map;
      }

      let db: PgClient | undefined;
      if (!opts.toJsonl) {
        if (!opts.commit) {
          // Dry run counts the source and writes nothing. It must not open a
          // read-only connection and then try to INSERT through it.
          log('Dry run: counting the source only. Pass --commit to write to Postgres.');
        } else {
          if (!dbUrl) {
            logError('DATABASE_URL is not set and --to-jsonl is omitted.');
            process.exit(2);
          }
          const { connect } = await lazy.pg();
          const { applySchema } = await lazy.schema();
          db = await connect(dbUrl, false);
          await applySchema(db); // ensure tables exist before upserting
        }
      }

      log('Starting backfill...');
      const { mirrorBackfill } = await lazy.backfill();
      const stats = await mirrorBackfill({
        connectionString: cs,
        readerAcsId: opts.readerAcsId,
        db,
        jsonlPath: opts.toJsonl,
        fromJsonl: opts.fromJsonl,
        twilio,
        concurrency: Math.max(1, Number(opts.concurrency ?? 4)),
        identityMap,
      });

      if (stats) {
        log(
          `Backfill ${opts.commit || opts.toJsonl ? 'complete' : 'dry run'}. ` +
            `Threads: ${stats.threads}, Participants: ${stats.participants}, ` +
            `Messages: ${stats.messages}, Identities: ${stats.identities}`,
        );
      } else {
        log('Backfill complete.');
      }

      // A JSONL source that yielded nothing reported three zeros and exited 0,
      // which this tool's exit codes define as clean. With --commit that reads
      // as a mirror populated successfully, when the path was wrong or the
      // extract never finished writing. Only for --from-jsonl: an ACS or
      // Twilio walk that genuinely finds an empty estate is a real answer, and
      // one that *fails* to list already exits 2 elsewhere.
      if (opts.fromJsonl && stats && stats.threads === 0 && stats.messages === 0) {
        if (db) await db.end().catch(() => undefined);
        logError(
          `No records read from ${opts.fromJsonl}. Nothing was mirrored, so this is not a ` +
            'completed backfill. Check the path, and that the extract finished writing.',
        );
        process.exit(2);
      }

      if (db) {
        await db.end().catch(() => undefined);
      }
    } catch (e) {
      logError(e instanceof Error ? e.message : String(e));
      process.exit(2);
    }
  });

const migrate = program.command('migrate').description('Replay an estate into a new ACS resource.');

migrate
  .command('rehearse')
  .description(
    'Write a synthetic thread to the target ACS resource and assert the four durability goals, then delete it.',
  )
  .option('--system-acs-id <id>', 'system ACS identity')
  .option('--non-system-acs-id <id>', 'non-system ACS identity')
  .option('--non-system-our-user-id <id>', 'non-system OUR UUID')
  .option('--keep', 'do not delete the rehearsed thread')
  .option('--json', 'print summary as JSON')
  .option('--mint', 'create the identities this needs, then remove them (for an empty target)')
  .action(
    async (opts: {
      systemAcsId?: string;
      nonSystemAcsId?: string;
      nonSystemOurUserId?: string;
      keep?: boolean;
      mint?: boolean;
      json?: boolean;
    }) => {
      try {
        // rehearse writes to ACS, so it takes the same guard as apply.
        const targetResourceGuid = await acsExpectResource();
        if (!targetResourceGuid) {
          logError(
            'ACS_EXPECT_RESOURCE is required. Rehearse writes a thread to the target and refuses without it.',
          );
          process.exit(2);
        }
        const cs = await acsConnectionString();
        if (!cs) {
          logError('ACS_CONNECTION_STRING is not set');
          process.exit(2);
        }
        // A fresh target resource has no identities and ACS only creates them
        // through the API, so demanding them up front made rehearse unusable on
        // exactly the resource it is meant for.
        if (!opts.mint && (!opts.systemAcsId || !opts.nonSystemAcsId)) {
          logError(
            'rehearse needs --system-acs-id and --non-system-acs-id, or --mint to create them for this run',
          );
          process.exit(2);
        }
        if (!opts.json) log('Starting rehearse...');
        const { migrateRehearse } = await lazy.rehearse();
        await migrateRehearse({
          connectionString: cs,
          targetResourceGuid,
          systemAcsId: opts.systemAcsId,
          nonSystemAcsId: opts.nonSystemAcsId,
          nonSystemOurUserId: opts.nonSystemOurUserId,
          keep: opts.keep,
          mint: opts.mint,
          quiet: opts.json,
        });
        if (opts.json) logJson({ passed: true, kept: !!opts.keep });
      } catch (e) {
        logError(e instanceof Error ? e.message : String(e));
        process.exit(2);
      }
    },
  );

migrate
  .command('extract')
  .description('Walk ACS and write a JSONL extract. Read-only.')
  .requiredOption('--out <path>', 'JSONL output path')
  .option('--reader-acs-id <id>', 'ACS identity to read as')
  .option('--concurrency <n>', 'threads walked at once (messages stay serial)', '4')
  .option('--thread-ids <file>', 'only these source thread IDs, one per line')
  .option('--changed-since <iso>', 'list threads active since this timestamp')
  .option('--margin <seconds>', 'overlap for --changed-since', '3600')
  .option('--also-thread-ids <file>', 'include quiet threads by ID')
  .option('--json', 'print summary as JSON')
  .option('--no-bodies', 'omit message text; the dump then works with plan and verify, not apply')
  .action(
    async (opts: {
      out: string;
      threadIds?: string;
      alsoThreadIds?: string;
      changedSince?: string;
      margin: string;
      json?: boolean;
      readerAcsId?: string;
      concurrency?: string;
      bodies?: boolean;
    }) => {
      try {
        const cs = await acsConnectionString();
        if (!cs) {
          logError('ACS_CONNECTION_STRING is not set');
          process.exit(2);
        }
        if (!opts.readerAcsId) {
          logError('--reader-acs-id is required');
          process.exit(2);
        }
        const { migrateExtract } = await lazy.extract();
        const stats = await migrateExtract({
          quiet: opts.json,
          threadIds: threadList(opts.threadIds),
          alsoThreadIds: threadList(opts.alsoThreadIds),
          changedSince: opts.changedSince,
          margin: Number(opts.margin),
          connectionString: cs,
          readerAcsId: opts.readerAcsId,
          outPath: opts.out,
          concurrency: Math.max(1, Number(opts.concurrency ?? 4)),
          withoutBodies: opts.bodies === false,
        });
        if (opts.json) logJson(stats);
      } catch (e) {
        logError(e instanceof Error ? e.message : String(e));
        process.exit(2);
      }
    },
  );

migrate
  .command('remap')
  .description('Map a grouped dump using trusted read-only host queries or TSV')
  .requiredOption('--from-jsonl <file>')
  .requiredOption('--out <file>')
  .requiredOption('--state <file>')
  .option('--config <path>')
  .option('--seed-from-db', 'read existing target identities from remap.seedQuery')
  .option('--commit', 'create output and append seeds')
  .option('--attachments <file>', 'manifest from migrate attachments: point attachment links at their moved files before replay')
  .option('--json', 'print summary as JSON')
  .action(
    async (opts: {
      fromJsonl: string;
      out: string;
      state: string;
      config?: string;
      seedFromDb?: boolean;
      commit?: boolean;
      attachments?: string;
      json?: boolean;
    }) => {
      let db: PgClient | undefined;
      let ledger: ReplayLedgerType | undefined;
      try {
        const { loadConfig, requireEnv } = await lazy.config();
        const settings = loadConfig(opts.config);
        const config = settings.remap;
        if (!config) throw new Error('Expected remap settings in threadvault.yml');
        const { prepare } = await import('./migrate/prepare.ts');
        const { ReplayLedger } = await lazy.state();
        const { sinkJsonl } = await import('./mirror/sink-jsonl.ts');
        const { sourceJsonlFile } = await lazy.sourceJsonl();
        const paths = await import('node:path');
        const { open, rename, unlink } = await import('node:fs/promises');
        if (new Set([opts.fromJsonl, opts.out, opts.state].map((v) => paths.resolve(v))).size !== 3)
          throw new Error('Use distinct input, output and state paths');
        const staged = ReplayLedger.snapshot(opts.state);
        const existingSeeds = staged.identities.size;
        const input = prepare({
          config,
          ledger: staged,
          guid: await acsExpectResource(),
          seed: !!opts.seedFromDb,
          source: sourceJsonlFile(opts.fromJsonl),
          query: async (sql) => {
            if (!/^\s*select\b/i.test(sql) || sql.trim().replace(/;$/, '').includes(';'))
              throw new Error('Expected one trusted SELECT per remap query');
            db ??= await (await lazy.pg()).connectReadOnly(requireEnv('DATABASE_URL'));
            try {
              return (await db.query<{ acs?: string; key?: string; thread?: string }>(sql)).rows;
            } catch {
              throw new Error('Remap SELECT failed');
            }
          },
        });
        const stats = { threads: 0, participants: 0, messages: 0, seeds: 0, committed: !!opts.commit };
        const relinked = { relinked: 0 };
        let rows: AsyncIterable<Rec> = input;
        if (opts.attachments) {
          const a = await import('./migrate/attachments.ts');
          const links = a.linksFrom(a.parseManifest(readFileSync(opts.attachments, 'utf8')));
          rows = a.relinkRecords(input, links, relinked, a.fieldsFrom(settings.attachments));
        }
        async function* counted() {
          for await (const row of rows) {
            if (row.kind === 'thread') stats.threads++;
            else if (row.kind === 'participant') stats.participants++;
            else stats.messages++;
            yield row;
          }
          if (!stats.threads) throw new Error('No threads to remap');
        }
        if (opts.commit) {
          const tmp = opts.out + '.partial' + (opts.out.endsWith('.gz') ? '.gz' : '');
          const reservation = await open(tmp, 'wx', 0o600);
          await reservation.close();
          try {
            await sinkJsonl(counted(), tmp);
            ledger = ReplayLedger.open(opts.state);
            for (const [key, id] of staged.identities)
              if (ledger.identities.has(key) && ledger.identities.get(key) !== id)
                throw new Error('Seed conflicts with ledger');
            const output = await open(opts.out, 'wx', 0o600);
            await output.close();
            for (const [key, id] of staged.identities)
              if (!ledger.identities.has(key)) ledger.recordIdentity(key, id);
            await rename(tmp, opts.out);
          } finally {
            await unlink(tmp).catch(() => undefined);
          }
        } else {
          for await (const row of counted()) void row;
        }
        stats.seeds = staged.identities.size - existingSeeds;
        if (opts.json) logJson(opts.attachments ? { ...stats, ...relinked } : stats);
        else {
          log('Remap summary', stats);
          if (opts.attachments) log(`Relinked ${relinked.relinked} attachment message(s)`);
        }
      } catch (e) {
        logError(e instanceof Error ? e.message : 'Remap failed');
        process.exitCode = 2;
      } finally {
        ledger?.close();
        await db?.end();
      }
    },
  );

migrate
  .command('apply')
  .description('Replay threads, participants, and messages onto the target ACS resource.')
  .option('--from-jsonl <path>', 'path to JSONL extract')
  .option('--from-mirror', 'read from Postgres mirror')
  .option(
    '--state <path>',
    'replay ledger: minted identities and per-thread progress. Makes the replay resumable and is the only link between replayed threads and the people in them. Keep it.',
  )
  .option(
    '--ensure-participants <path>',
    'JSONL of {"legacyThreadId","key"}: people who must be on a replayed thread even when the source left them off. key is a ledger key (our user id, or old ACS id).',
  )
  .option('--incremental', 'compare finished threads and send new IDs only')
  .option('--admin-acs-id <id>', 'target member that can invite a replacement migrator')
  .option('--workers <n>', 'parallel replay lanes, 1–64', '1')
  .option('--force', 'accept changed incremental history, never resend known IDs')
  .option('--json', 'print summary as JSON')
  .option('--commit', 'must be passed to write to ACS (otherwise dry-run)')
  .action(
    async (opts: {
      fromJsonl?: string;
      fromMirror?: boolean;
      state?: string;
      incremental?: boolean;
      workers: string;
      adminAcsId?: string;
      force?: boolean;
      json?: boolean;
      ensureParticipants?: string;
      commit?: boolean;
    }) => {
      let db: PgClient | undefined;
      let ledger: ReplayLedgerType | undefined;
      try {
        const targetResourceGuid = await acsExpectResource();
        if (!targetResourceGuid) {
          logError('ACS_EXPECT_RESOURCE is required. The command refuses to write without it.');
          process.exit(2);
        }

        const cs = await acsConnectionString();
        if (!cs) {
          logError('ACS_CONNECTION_STRING is not set');
          process.exit(2);
        }

        let sourceStream: AsyncIterable<Rec>;
        if (opts.fromJsonl) {
          sourceStream = (await lazy.sourceJsonl()).sourceJsonlFile(opts.fromJsonl);
        } else if (opts.fromMirror) {
          const dbUrl = process.env.DATABASE_URL;
          if (!dbUrl) {
            logError('DATABASE_URL is not set for --from-mirror');
            process.exit(2);
          }
          db = await (await lazy.pg()).connectReadOnly(dbUrl);
          sourceStream = (await lazy.sourcePostgres()).sourcePostgres(db);
        } else {
          logError('Must specify --from-jsonl or --from-mirror');
          process.exit(2);
        }

        const { ReplayLedger } = await lazy.state();
        if (opts.incremental && !opts.state) throw new Error('--incremental requires --state');
        ledger = !opts.state ? ReplayLedger.ephemeral()
          : opts.commit ? ReplayLedger.open(opts.state, opts.incremental)
          : opts.incremental ? ReplayLedger.read(opts.state) : ReplayLedger.snapshot(opts.state);
        if (opts.incremental && !ledger.threads.size) throw new Error('--incremental requires a populated thread ledger');
        const doneThreads = [...ledger.threads.values()].filter((t) => t.done).length;
        if (!opts.json && opts.state && (ledger.identities.size || ledger.threads.size)) {
          log(
            `Resuming from ${opts.state}: ${ledger.identities.size} identit(ies), ` +
              `${doneThreads} thread(s) already replayed`,
          );
        }
        if (!opts.state && opts.commit) {
          logError(
            'WARNING: --state is not set. Minted identities and replay progress are discarded when ' +
              'this process exits, so no real user will be able to open the replayed threads and an ' +
              'interrupted run cannot be resumed without duplicating everything it already wrote.',
          );
        }

        const { migrateApply, parseEnsureParticipants } = await lazy.apply();
        const ensureParticipants = opts.ensureParticipants
          ? parseEnsureParticipants(readList(opts.ensureParticipants))
          : undefined;
        const fileSource = opts.fromJsonl ? (await lazy.sourceJsonl()).sourceJsonlFile : undefined;
        const stats = await migrateApply({
          reopen: fileSource ? () => fileSource(opts.fromJsonl!) : undefined,
          incremental: opts.incremental,
          workers: Number(opts.workers),
          adminAcsId: opts.adminAcsId,
          force: opts.force,
          quiet: opts.json,
          connectionString: cs,
          sourceStream,
          targetResourceGuid,
          commit: !!opts.commit,
          ledger,
          ensureParticipants,
        });
        if (opts.json) logJson(stats);
      } catch (e) {
        logError(e instanceof Error ? e.message : String(e));
        process.exit(2);
      } finally {
        // Close even on failure: entries written before the crash are real, and a
        // resumed run reads them rather than duplicating the work they describe.
        ledger?.close();
        if (db) {
          await db.end().catch(() => undefined);
        }
      }
    },
  );

migrate
  .command('plan')
  .description('Inspect a dump and flag gaps before you replay. Read-only.')
  .option('--from-jsonl <path>', 'JSONL extract to inspect')
  .option('--from-mirror', 'inspect the Postgres mirror instead of a JSONL file')
  .option('--incremental', 'compare selected source threads against the ledger offline')
  .option('--state <path>', 'existing replay ledger')
  .option('--json', 'print the plan as JSON')
  .action(
    async (opts: {
      fromJsonl?: string;
      fromMirror?: boolean;
      incremental?: boolean;
      state?: string;
      json?: boolean;
    }) => {
      let db: PgClient | undefined;
      try {
        const targetResourceGuid = (await acsExpectResource()) ?? undefined;
        let sourceStream: AsyncIterable<Rec>;
        if (opts.fromJsonl) {
          sourceStream = (await lazy.sourceJsonl()).sourceJsonlFile(opts.fromJsonl);
        } else if (opts.fromMirror) {
          const dbUrl = process.env.DATABASE_URL;
          if (!dbUrl) {
            logError('DATABASE_URL is not set for --from-mirror');
            process.exit(2);
          }
          db = await (await lazy.pg()).connectReadOnly(dbUrl);
          sourceStream = (await lazy.sourcePostgres()).sourcePostgres(db);
        } else {
          logError('Must specify --from-jsonl or --from-mirror');
          process.exit(2);
        }

        if (opts.incremental) {
          if (!opts.state) throw new Error('--incremental requires --state');
          const { indexMessages, compare, summary } = await import('./migrate/incremental.ts');
          const ledger = (await lazy.state()).ReplayLedger.read(opts.state);
          const index = await indexMessages(sourceStream);
          if (!index.size) throw new Error('No records read for incremental plan');
          const { report } = compare(index, ledger);
          if (opts.json) logJson(report);
          else log(summary(report));
          if (report.shrunk || report.prefixMismatches || report.unverified) process.exitCode = 1;
          return;
        }
        const { migratePlan, logPlan } = await lazy.plan();
        const report = await migratePlan(sourceStream, targetResourceGuid);
        if (opts.json) {
          logJson(report);
        } else {
          logPlan(report, targetResourceGuid);
        }
        // A dump with nothing in it printed a row of zeros and exited 0, which
        // this tool's exit codes define as clean. plan is step 1 before apply, so
        // a mistyped path or an extract that never finished writing read as a
        // successful plan of an estate with nothing wrong with it.
        if (report.threads === 0 && report.participants === 0 && report.messages === 0) {
          logError(
            `No records read from ${opts.fromJsonl ?? 'the mirror'}. Nothing to plan, so this ` +
              'is not a clean estate. Check the path, and that the extract finished writing.',
          );
          process.exit(2);
        }
      } catch (e) {
        logError(e instanceof Error ? e.message : String(e));
        process.exit(2);
      } finally {
        if (db) {
          await db.end().catch(() => undefined);
        }
      }
    },
  );

migrate
  .command('verify')
  .description('Read a replayed estate back and prove it matches the source. Read-only.')
  .option('--from-jsonl <path>', 'the JSONL extract that was replayed')
  .option('--from-mirror', 'the Postgres mirror that was replayed')
  .requiredOption('--state <path>', 'the replay ledger written by migrate apply')
  .option('--reader-acs-id <id>', 'identity to read the target as')
  .option('--ensure-participants <file>', 'same additional members as apply')
  .option('--order-sample <n>', 'check original timestamps in replay order', '0')
  .option('--thread-ids <file>', 'verify only these source IDs')
  .option('--concurrency <n>', 'threads verified at once', '4')
  .option('--json', 'print the report as JSON')
  .action(
    async (opts: {
      fromJsonl?: string;
      fromMirror?: boolean;
      state: string;
      orderSample: string;
      threadIds?: string;
      ensureParticipants?: string;
      readerAcsId?: string;
      concurrency?: string;
      json?: boolean;
    }) => {
      let db: PgClient | undefined;
      let ledger: ReplayLedgerType | undefined;
      try {
        const cs = await acsConnectionString();
        if (!cs) {
          logError('ACS_CONNECTION_STRING is not set (point it at the TARGET resource)');
          process.exit(2);
        }

        let sourceStream: AsyncIterable<Rec>;
        if (opts.fromJsonl) {
          sourceStream = (await lazy.sourceJsonl()).sourceJsonlFile(opts.fromJsonl);
        } else if (opts.fromMirror) {
          const dbUrl = process.env.DATABASE_URL;
          if (!dbUrl) {
            logError('DATABASE_URL is not set for --from-mirror');
            process.exit(2);
          }
          db = await (await lazy.pg()).connectReadOnly(dbUrl);
          sourceStream = (await lazy.sourcePostgres()).sourcePostgres(db);
        } else {
          logError('Must specify --from-jsonl or --from-mirror');
          process.exit(2);
        }

        ledger = (await lazy.state()).ReplayLedger.read(opts.state);
        const { migrateVerify, formatVerify, verifyExitCode } = await lazy.verify();
        const report = await migrateVerify({
          ensureParticipants: opts.ensureParticipants
            ? (await lazy.apply()).parseEnsureParticipants(readList(opts.ensureParticipants))
            : undefined,
          orderSample: Number(opts.orderSample),
          threadIds: threadList(opts.threadIds),
          connectionString: cs,
          sourceStream,
          ledger,
          readerAcsId: opts.readerAcsId,
          concurrency: Math.max(1, Number(opts.concurrency ?? 4)),
        });

        if (opts.json) logJson(report);
        else log(formatVerify(report));
        process.exit(verifyExitCode(report));
      } catch (e) {
        logError(e instanceof Error ? e.message : String(e));
        process.exit(2);
      } finally {
        ledger?.close();
        if (db) {
          await db.end().catch(() => undefined);
        }
      }
    },
  );

migrate
  .command('reattribute')
  .description('Fill missing replay sender UUIDs from a remapped extract')
  .requiredOption('--from-jsonl <path>', 'Remapped source extract')
  .requiredOption('--state <path>', 'Replay ledger (read only)')
  .option('--reader-acs-id <id>', 'Read as this target member')
  .option('--thread-ids <path>', 'One source thread ID per line')
  .option('--commit', 'Update metadata and verify each change')
  .option('--json', 'Print counts as JSON')
  .action(async (opts: {
    fromJsonl: string;
    state: string;
    readerAcsId?: string;
    threadIds?: string;
    commit?: boolean;
    json?: boolean;
  }) => {
    try {
      const connectionString = await acsConnectionString();
      const targetResourceGuid = await acsExpectResource();
      if (!connectionString || !targetResourceGuid) {
        logError('Set ACS_CONNECTION_STRING and ACS_EXPECT_RESOURCE for the target.');
        process.exitCode = 2;
        return;
      }
      const { migrateReattribute } = await import('./migrate/reattribute.ts');
      const { ReplayLedger } = await lazy.state();
      const report = await migrateReattribute({
        connectionString,
        targetResourceGuid,
        ledger: ReplayLedger.read(opts.state, true),
        sourceStream: (await lazy.sourceJsonl()).sourceJsonlFile(opts.fromJsonl, true),
        threadIds: threadList(opts.threadIds),
        readerAcsId: opts.readerAcsId,
        commit: opts.commit,
      });
      if (opts.json) logJson(report);
      else log((opts.commit ? 'Reattribute' : 'Dry run') + ' ' + JSON.stringify(report));
      const { unavailable, conflicts, ambiguous, missing, changed, failed } = report;
      process.exitCode = unavailable + conflicts + ambiguous + missing + changed + failed ? 1 : 0;
    } catch {
      logError('Cannot reattribute. Check the target resource, ledger, source IDs, timestamps and sender UUIDs.');
      process.exitCode = 2;
    }
  });

migrate
  .command('attachments')
  .description('List the attachment files a dump links to in another storage account, to copy before relinking')
  .requiredOption('--from-jsonl <path>', 'extract dump')
  .requiredOption('--out <path>', 'manifest CSV to write (holds file names: treat as PHI)')
  .option('--files <path>', 'also write each source blob name once per line, for azcopy --list-of-files')
  .option('--config <path>', 'threadvault.yml with an attachments section')
  .option('--check', 'HEAD each file at ATTACHMENTS_SOURCE_SAS_URL, and its copy at ATTACHMENTS_TARGET_SAS_URL when set')
  .option('--json', 'print counts as JSON')
  .action(async (opts: { fromJsonl: string; out: string; files?: string; config?: string; check?: boolean; json?: boolean }) => {
    try {
      const { loadConfig, requireEnv } = await lazy.config();
      const settings = loadConfig(opts.config).attachments;
      if (!settings) throw new Error('Expected an attachments section in threadvault.yml');
      const a = await import('./migrate/attachments.ts');
      const rows = [];
      for await (const r of a.findAttachments((await lazy.sourceJsonl()).sourceJsonlFile(opts.fromJsonl), settings))
        rows.push(r);
      const check = opts.check
        ? await a.checkFiles(rows, {
            sourceSasUrl: requireEnv('ATTACHMENTS_SOURCE_SAS_URL'),
            targetSasUrl: process.env.ATTACHMENTS_TARGET_SAS_URL?.trim() || undefined,
          })
        : undefined;
      const { writeFileSync } = await import('node:fs');
      writeFileSync(opts.out, a.toCsv(rows), { mode: 0o600 });
      const names = a.filesToCopy(rows);
      if (opts.files) writeFileSync(opts.files, names.map((n) => n + '\n').join(''), { mode: 0o600 });
      const statuses: Record<string, number> = {};
      for (const r of rows) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      const report = { messages: rows.length, files: names.length, statuses, ...(check ? { check } : {}) };
      if (opts.json) logJson(report);
      else log('Attachments ' + JSON.stringify(report));
      process.exit(rows.every((r) => r.status === 'ok') ? 0 : 1);
    } catch (e) {
      logError(e instanceof Error ? e.message : String(e));
      process.exit(2);
    }
  });

migrate
  .command('relink')
  .description('Point replayed attachment messages at their moved files, editing each as its sender. Dry-run unless --commit.')
  .requiredOption('--attachments <path>', 'manifest from migrate attachments')
  .requiredOption('--state <path>', 'replay ledger (read only)')
  .option('--reader-acs-id <id>', 'read threads as this target member (default: the live migrator)')
  .option('--thread-ids <path>', 'one source thread ID per line')
  .option('--config <path>', 'threadvault.yml naming the attachment fields')
  .option('--commit', 'edit messages and read each edit back')
  .option('--json', 'print counts as JSON')
  .action(async (opts: { attachments: string; state: string; readerAcsId?: string; threadIds?: string; config?: string; commit?: boolean; json?: boolean }) => {
    try {
      const connectionString = await acsConnectionString();
      const targetResourceGuid = await acsExpectResource();
      if (!connectionString || !targetResourceGuid) {
        logError('Set ACS_CONNECTION_STRING and ACS_EXPECT_RESOURCE for the target.');
        process.exit(2);
      }
      const { loadConfig } = await lazy.config();
      const a = await import('./migrate/attachments.ts');
      const { migrateRelink } = await import('./migrate/relink.ts');
      const { ReplayLedger } = await lazy.state();
      const report = await migrateRelink({
        connectionString,
        targetResourceGuid,
        ledger: ReplayLedger.read(opts.state, true),
        manifest: a.parseManifest(readFileSync(opts.attachments, 'utf8')),
        fields: a.fieldsFrom(loadConfig(opts.config).attachments),
        readerAcsId: opts.readerAcsId,
        threadIds: threadList(opts.threadIds),
        commit: opts.commit,
      });
      if (opts.json) logJson(report);
      else log((opts.commit ? 'Relink ' : 'Dry run ') + JSON.stringify(report));
      const { threadsUnavailable, notReplayed, notOurs, changed, failed } = report;
      process.exit(threadsUnavailable + notReplayed + notOurs + changed + failed ? 1 : 0);
    } catch (e) {
      logError(e instanceof Error ? e.message : String(e));
      process.exit(2);
    }
  });

migrate
  .command('relink-previews')
  .description("Rewrite the host app's copies of attachment messages, such as last-message previews. One transaction; dry-run unless --commit.")
  .requiredOption('--attachments <path>', 'manifest from migrate attachments')
  .requiredOption('--preview <column...>', 'table.column or schema.table.column holding message content')
  .option('--config <path>', 'threadvault.yml naming the attachment fields')
  .option('--commit', 'write the changes (otherwise roll back)')
  .option('--json', 'print counts as JSON')
  .action(async (opts: { attachments: string; preview: string[]; config?: string; commit?: boolean; json?: boolean }) => {
    let db: Pick<PgClient, 'query' | 'end'> | undefined;
    try {
      const { loadConfig, requireEnv } = await lazy.config();
      const a = await import('./migrate/attachments.ts');
      const { relinkPreviews } = await import('./migrate/relink.ts');
      const manifest = a.parseManifest(readFileSync(opts.attachments, 'utf8'));
      const fields = a.fieldsFrom(loadConfig(opts.config).attachments);
      db = await (await lazy.pg()).connect(requireEnv('DATABASE_URL'), !opts.commit);
      const report = await relinkPreviews({ db, columns: opts.preview, manifest, fields, commit: opts.commit });
      if (opts.json) logJson(report);
      else log((opts.commit ? 'Relinked previews ' : 'Dry run ') + JSON.stringify(report));
      process.exit(0);
    } catch (e) {
      logError(e instanceof Error ? e.message : String(e));
      process.exit(2);
    } finally {
      await db?.end().catch(() => undefined);
    }
  });

migrate
  .command('writeback')
  .description("Point the host app's thread and user rows at what apply created. Dry-run unless --commit.")
  .requiredOption('--state <path>', 'the replay ledger written by migrate apply')
  .option('--config <path>', 'path to threadvault.yml describing the host tables')
  .option('--commit', 'must be passed to write to the host database (otherwise dry-run)')
  .option('--clear-stale', "with --commit: set users left on another resource's identity to NULL, so the app mints a new one")
  .option('--json', 'print the report as JSON')
  .action(async (opts: { state: string; config?: string; commit?: boolean; clearStale?: boolean; json?: boolean }) => {
    let db: PgClient | undefined;
    let ledger: ReplayLedgerType | undefined;
    try {
      const dbUrl = process.env.DATABASE_URL;
      if (!dbUrl) {
        logError('DATABASE_URL is not set (point it at the HOST application database)');
        process.exit(2);
      }
      const { host } = (await lazy.config()).loadConfig(opts.config);
      if (!host) {
        logError('writeback needs a threadvault.yml `host:` section naming the users and threads tables.');
        process.exit(2);
      }
      ledger = (await lazy.state()).ReplayLedger.open(opts.state);
      if (!ledger.identities.size && !ledger.threads.size) {
        logError(`No ledger entries read from ${opts.state}. Nothing to write back.`);
        process.exit(2);
      }

      const { connect } = await lazy.pg();
      db = await connect(dbUrl, !opts.commit);
      const { migrateWriteback, formatWriteback, writebackExitCode } = await lazy.writeback();
      const report = await migrateWriteback({
        db,
        host,
        ledger,
        commit: !!opts.commit,
        clearStale: !!opts.clearStale,
        expectResource: (await acsExpectResource()) || undefined,
      });
      if (opts.json) logJson(report);
      else log(formatWriteback(report));
      process.exitCode = writebackExitCode(report);
    } catch (e) {
      logError(e instanceof Error ? e.message : String(e));
      process.exit(2);
    } finally {
      ledger?.close();
      if (db) await db.end().catch(() => undefined);
    }
  });

/**
 * Exported so tests can drive the same commander program a user drives.
 *
 * Every command was wired up here and tested nowhere: this file sat at 0%
 * coverage while the suite was green. Two commands shipped unusable as a
 * result - `migrate rehearse` demanded identities that could not be obtained,
 * and nothing noticed, because the only thing CI ran against it was --help.
 */
export { program };

/**
 * True when `argv1` is this file, also when reached through a link. npm runs a
 * Linux or macOS install through the symlink `node_modules/.bin/threadvault`,
 * and Node resolves links for `import.meta.url` but not for argv[1]: comparing
 * the two as written made every such install exit 0 having done nothing, so a
 * `doctor` gate passed without running a single check.
 */
export function isEntrypoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

// Parse only when this file is the program being run. Without the guard,
// importing it in a test would consume the test runner argv and exit.
if (isEntrypoint(process.argv[1], import.meta.url)) {
  program.parseAsync(process.argv).catch((e: unknown) => {
    logError(e instanceof Error ? e.message : String(e));
    process.exit(2);
  });
}
