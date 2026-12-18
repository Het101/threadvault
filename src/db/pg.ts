import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lookup } from 'node:dns';
import { promisify } from 'node:util';
import pg from 'pg';

const { Client } = pg;
const dnsLookup = promisify(lookup) as (
  h: string,
  o: { family: number },
) => Promise<{ address: string }>;

export type PgClient = pg.Client;

/**
 * Azure Postgres Flexible Server refuses unencrypted connections. Verify the
 * certificate by default: this connection carries database credentials and PHI,
 * and an unverified TLS session is a TLS session anyone in the path can read.
 * Azure's roots are in Node's bundled trust store, and `servername` below keeps
 * verification working even though we dial a resolved address. Local hosts stay
 * plain. PG_SSL_NO_VERIFY=true is the escape hatch for a private CA.
 */
export function sslFor(host: string): false | { rejectUnauthorized: boolean } {
  if (/^(localhost|127\.0\.0\.1|::1|host\.docker\.internal)$/i.test(host)) return false;
  return { rejectUnauthorized: process.env.PG_SSL_NO_VERIFY !== 'true' };
}

const dnsCache = new Map<string, string>();

for (const pair of (process.env.PG_HOST_OVERRIDE ?? '').split(',')) {
  const [host, addr] = pair.split('=').map((x) => x.trim());
  if (host && addr) dnsCache.set(host, addr);
}

export async function resolveOnce(host: string): Promise<string> {
  if (/^[0-9.]+$/.test(host) || host.includes(':')) return host;
  const hit = dnsCache.get(host);
  if (hit) return hit;
  const { address } = await dnsLookup(host, { family: 4 });
  dnsCache.set(host, address);
  return address;
}

type PgConfig = {
  user: string;
  password: string;
  host: string;
  port: number;
  database: string;
  statement_timeout: number;
  ssl: false | { rejectUnauthorized: boolean; servername?: string };
};

/** PG_STATEMENT_TIMEOUT_MS: per-statement limit; 0 turns it off. Default 2 minutes. */
export function statementTimeoutMs(): number {
  const raw = process.env.PG_STATEMENT_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 120_000;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms < 0)
    throw new Error(`PG_STATEMENT_TIMEOUT_MS must be a whole number of milliseconds, got "${raw}"`);
  return ms;
}

// Match the configured DNS alias, before resolveOnce replaces it with an IP.
async function passfile(fields: string[]): Promise<string> {
  const path = process.env.PGPASSFILE || join(homedir(), '.pgpass');
  const file = await open(path, 'r').catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (!file) return '';
  try {
    const info = await file.stat();
    if (!info.isFile() || (process.platform !== 'win32' && info.mode & 0o077)) return '';
    for (const line of (await file.readFile('utf8')).split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const parts: string[] = [];
      let field = '';
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\' && i + 1 < line.length) field += line[++i];
        else if (line[i] === ':' && parts.length < 4) {
          parts.push(field);
          field = '';
        } else field += line[i];
      }
      if (fields.every((v, i) => parts[i] === '*' || parts[i] === v)) return field;
    }
    return '';
  } finally {
    await file.close();
  }
}

export async function pgConfigFor(url: string): Promise<PgConfig> {
  const u = new URL(url);
  const host = u.hostname;
  const servername = process.env.PG_TLS_SERVERNAME?.trim();
  const tls = servername ? { rejectUnauthorized: true } : sslFor(host);
  const user = decodeURIComponent(u.username);
  const database = decodeURIComponent(u.pathname.slice(1));
  return {
    user,
    password:
      decodeURIComponent(u.password) || (await passfile([host, u.port || '5432', database, user])),
    host: await resolveOnce(host),
    port: Number(u.port || 5432),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    statement_timeout: statementTimeoutMs(),
    ssl: tls === false ? false : { ...tls, servername: servername || host },
  };
}

export async function connect(url: string, readOnly: boolean): Promise<PgClient> {
  const cfg = await pgConfigFor(url);
  const attempts = Math.max(1, Number(process.env.PG_CONNECT_ATTEMPTS || 5));
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const c = new Client(cfg);
    c.on('error', () => undefined);
    try {
      await c.connect();
      if (readOnly) await c.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
      return c;
    } catch (e) {
      lastErr = e;
      await c.end().catch(() => undefined);
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, Math.min(8_000, 1_000 * 2 ** (attempt - 1))));
      }
    }
  }
  throw lastErr;
}

export function connectReadOnly(url: string): Promise<PgClient> {
  return connect(url, true);
}

/** Quote an identifier we already validated as /^[A-Za-z_][A-Za-z0-9_]*$/. */
export function qid(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
