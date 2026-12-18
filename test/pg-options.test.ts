import { it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgConfigFor } from '../src/db/pg.ts';

it('uses pgpass for the alias before DNS and validates the TLS name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tv-pass-'));
  const file = join(dir, 'pass');
  try {
    writeFileSync(file, '192.0.2.1:5432:other:k:x\n192.0.2.1:5432:d:k:a\\:b\n', { mode: 0o600 });
    vi.stubEnv('PGPASSFILE', file);
    vi.stubEnv('PG_TLS_SERVERNAME', 'db.example.invalid');
    expect(await pgConfigFor('postgres://k@192.0.2.1/d')).toMatchObject({
      password: 'a:b',
      ssl: { servername: 'db.example.invalid', rejectUnauthorized: true },
    });
    expect((await pgConfigFor('postgres://k:override@192.0.2.1/d')).password).toBe('override');
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  }
});
