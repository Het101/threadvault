import { afterAll, beforeAll, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, symlinkSync, rmSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { build } from 'tsup';
import config from '../tsup.config.ts';

const dir = mkdtempSync(resolve('.tv-build-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeAll(async () => {
  await build({ ...config, config: false, outDir: dir, silent: true });
}, 120000);

it('builds the typed entry and runs offline remap and plan', () => {
  expect(existsSync(join(dir, 'migrate.d.ts'))).toBe(true);
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [join(dir, 'cli.js'), 'migrate', ...args, '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
  writeFileSync(join(dir, 'threadvault.yml'), 'remap:\n  mapTsv: map.tsv\n');
  writeFileSync(join(dir, 'map.tsv'), 'old\tu\n');
  writeFileSync(
    join(dir, 'input.jsonl'),
    JSON.stringify({ kind: 'thread', legacyThreadId: 't' }) +
      '\n' +
      JSON.stringify({ kind: 'participant', legacyThreadId: 't', acsId: 'old' }),
  );
  const args = [
    'remap',
    '--from-jsonl',
    'input.jsonl',
    '--out',
    'new.jsonl.gz',
    '--state',
    'state.jsonl',
  ];
  expect(JSON.parse(run(...args))).toMatchObject({ participants: 1, committed: false });
  expect(existsSync(join(dir, 'new.jsonl.gz'))).toBe(false);
  expect(existsSync(join(dir, 'state.jsonl'))).toBe(false);
  expect(JSON.parse(run(...args, '--commit'))).toMatchObject({ committed: true });
  writeFileSync(
    join(dir, 'state.jsonl'),
    JSON.stringify({ t: 'thread', legacy: 't', target: 'new', messages: 0, done: true }),
  );
  expect(
    JSON.parse(run('plan', '--incremental', '--from-jsonl', 'new.jsonl.gz', '--state', 'state.jsonl')),
  ).toMatchObject({ unchanged: 1 });
}, 60000);

it('runs the built CLI via symlink', (ctx) => {
  const link = join(dir, 'threadvault');
  try {
    symlinkSync(join(dir, 'cli.js'), link);
  } catch (e) {
    if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') return ctx.skip();
    throw e;
  }
  expect(execFileSync(process.execPath, [link, '--version'], { encoding: 'utf8' }).trim()).toMatch(
    /^\d+\.\d+\.\d+$/,
  );
});

it('exposes the metadata correction command in the built CLI', () => {
  const help = execFileSync(process.execPath, [join(dir, 'cli.js'), 'migrate', 'reattribute', '--help'], {
    cwd: dir,
    encoding: 'utf8',
  });
  for (const flag of ['--from-jsonl', '--state', '--commit', '--thread-ids', '--reader-acs-id', '--json']) {
    expect(help).toContain(flag);
  }
});
