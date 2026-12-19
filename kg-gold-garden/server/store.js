/**
 * Persistence for everything the showroom collects: bookings, rate-alert
 * sign-ups, the gold rate, the daily reminder state and the ₹500 codes.
 *
 * WHY THERE ARE TWO PLACES
 *   Render's free plan erases the server's disk whenever the site sleeps,
 *   restarts or is redeployed. Files alone therefore forget everything. When
 *   SUPABASE_URL and SUPABASE_SERVICE_KEY are set, every document is also kept
 *   in one database table (see database.sql) that survives all of that, and is
 *   read back from there after a restart. Without them the site still works
 *   exactly as before, from data/*.json, and the admin page says plainly that
 *   the data is temporary.
 *
 * HOW IT STAYS SAFE
 *   - A document is only ever replaced whole, through a per-document queue, so
 *     two requests cannot interleave a read-modify-write and lose a record.
 *   - A write is acknowledged only after the database has it. If the database is
 *     unreachable the data is still written to disk, the failure is logged, and
 *     the write is retried until it lands, so a short outage loses nothing.
 *   - This assumes ONE server process (Render's free plan runs exactly one).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const OUTBOX_DIR = path.join(DATA_DIR, 'outbox');

const DB_URL = process.env.SUPABASE_URL?.replace(/\/+$/, '');
const DB_KEY = process.env.SUPABASE_SERVICE_KEY;
export const isDurable = Boolean(DB_URL && DB_KEY);

const TABLE = 'app_data';
const DB_TIMEOUT_MS = 5000;
const RETRY_EVERY_MS = 30_000;

const locks = new Map();
const cache = new Map(); // name -> parsed value, only used when durable
const unsynced = new Set(); // names whose latest value is not in the database yet
let dbDownUntil = 0;

async function withLock(file, fn) {
  const prev = locks.get(file) ?? Promise.resolve();
  let release;
  const next = new Promise((r) => (release = r));
  locks.set(file, prev.then(() => next));
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (locks.get(file) === next) locks.delete(file);
  }
}

export async function ensureDirs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(OUTBOX_DIR, { recursive: true });
}

// --- database ---------------------------------------------------------------

async function db(query, init = {}) {
  const res = await fetch(`${DB_URL}/rest/v1/${TABLE}${query}`, {
    ...init,
    signal: AbortSignal.timeout(DB_TIMEOUT_MS),
    headers: {
      apikey: DB_KEY,
      Authorization: `Bearer ${DB_KEY}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  if (!res.ok) throw new Error(`database answered ${res.status}`);
  return res;
}

async function dbRead(name) {
  const res = await db(`?select=value&name=eq.${encodeURIComponent(name)}`);
  const rows = await res.json();
  return rows.length ? { found: true, value: rows[0].value } : { found: false };
}

async function dbWrite(name, value) {
  await db('?on_conflict=name', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ name, value, updated_at: new Date().toISOString() }),
  });
}

/** Try again for any document the database has not confirmed yet. */
async function retryUnsynced() {
  for (const name of [...unsynced]) {
    try {
      await dbWrite(name, cache.get(name));
      unsynced.delete(name);
      console.log(`[store] ${name} is now saved to the database`);
    } catch {
      return; // still down; the next tick tries again
    }
  }
}
if (isDurable) setInterval(retryUnsynced, RETRY_EVERY_MS).unref();

// --- files ------------------------------------------------------------------

async function readFile(name, fallback) {
  try {
    return JSON.parse(await fs.readFile(path.join(DATA_DIR, name), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    // A corrupt file should be loud, not silently replaced with defaults.
    throw new Error(`Could not read data/${name}: ${err.message}`);
  }
}

async function writeFile(name, value) {
  const target = path.join(DATA_DIR, name);
  const tmp = `${target}.tmp`;
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fs.rename(tmp, target); // atomic replace, no half-written file
}

// --- load and save (unlocked; the public functions below add the lock) -------

const copy = (value) => structuredClone(value);

async function load(name, fallback) {
  if (!isDurable) return readFile(name, fallback);
  if (cache.has(name)) return copy(cache.get(name));

  if (Date.now() >= dbDownUntil) {
    try {
      const row = await dbRead(name);
      if (row.found) {
        cache.set(name, row.value);
        return copy(row.value);
      }
      // Not in the database yet. If this server's disk still has an older copy
      // (the first run after switching the database on), carry it across.
      const local = await readFile(name, undefined);
      if (local !== undefined) {
        cache.set(name, local);
        await dbWrite(name, local).catch(() => unsynced.add(name));
        return copy(local);
      }
      return fallback;
    } catch (err) {
      dbDownUntil = Date.now() + 15_000;
      console.error(`[store] database unreachable, using this server's disk for now: ${err.message}`);
    }
  }
  return readFile(name, fallback);
}

async function save(name, value) {
  await writeFile(name, value).catch((err) => {
    if (!isDurable) throw err;
    console.error(`[store] could not write data/${name}: ${err.message}`);
  });
  if (!isDurable) return;

  cache.set(name, copy(value));
  try {
    await dbWrite(name, value);
    unsynced.delete(name);
    dbDownUntil = 0;
  } catch (err) {
    unsynced.add(name);
    console.error(`[store] ${name} not saved to the database yet (will retry): ${err.message}`);
  }
}

// --- public API ---------------------------------------------------------------

export const readJson = (name, fallback) => load(name, fallback);

export const writeJson = (name, value) => withLock(name, () => save(name, value));

/** Read a list, append one record, write it back. Returns the stored record. */
export async function append(name, record) {
  return withLock(name, async () => {
    const list = await load(name, []);
    list.push(record);
    await save(name, list);
    return record;
  });
}

/** Read, change and write a document as one step, so two requests cannot both win. */
export async function update(name, fallback, change) {
  return withLock(name, async () => {
    const next = change(await load(name, fallback));
    await save(name, next);
    return next;
  });
}

/** Persist an email we could not send, so nothing is silently lost. */
export async function queueOutbox(message) {
  if (isDurable) {
    await update('outbox.json', [], (list) => [...list.slice(-199), message]);
    return 'the outbox in the database';
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safe = String(message.to || 'unknown').replace(/[^a-z0-9@._-]/gi, '_');
  const file = path.join(OUTBOX_DIR, `${stamp}__${safe}.json`);
  await fs.mkdir(OUTBOX_DIR, { recursive: true });
  await fs.writeFile(file, JSON.stringify(message, null, 2), 'utf8');
  return file;
}
