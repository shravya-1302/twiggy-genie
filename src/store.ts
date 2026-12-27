import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { DATABASE_URL, DB_PATH } from './config.js';
import type { Confirmation, DB, Order, User } from './types.js';

const EMPTY_DB: DB = { users: [], carts: [], orders: [], confirmations: [], counters: { user: 0, order: 0 } };
/** Writes are batched for this many milliseconds to avoid a disk write per change. */
const SAVE_DEBOUNCE_MS = 75;

function normalize(raw: Partial<DB> | null | undefined): DB {
  return {
    users: raw?.users ?? [],
    carts: raw?.carts ?? [],
    orders: raw?.orders ?? [],
    confirmations: raw?.confirmations ?? [],
    counters: raw?.counters ?? { user: 0, order: 0 },
  };
}

function loadDb(): DB {
  try {
    if (fs.existsSync(DB_PATH)) {
      const raw = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')) as Partial<DB>;
      return normalize(raw);
    }
  } catch (err) {
    console.warn('[store] could not read db file, starting fresh:', (err as Error).message);
  }
  return structuredClone(EMPTY_DB);
}

// Postgres (Neon) storage is used when DATABASE_URL is set. Otherwise a local JSON file is used.
const pool = DATABASE_URL
  ? new pg.Pool({
      connectionString: DATABASE_URL,
      ssl: /(?:localhost|127\.0\.0\.1)/.test(DATABASE_URL) ? undefined : { rejectUnauthorized: false },
      max: 3,
    })
  : null;
/** 'postgres' when DATABASE_URL is set, else 'file'. */
export const STORE_KIND: 'postgres' | 'file' = pool ? 'postgres' : 'file';
/** True only after data was loaded from Postgres. Stays false if the first load failed, so an empty in-memory DB is never written over the stored data. */
export let PG_CONNECTED = false;

async function loadFromPostgres(): Promise<DB | null> {
  if (!pool) return null;
  await pool.query('CREATE TABLE IF NOT EXISTS twiggy_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
  const res = await pool.query<{ data: Partial<DB> }>('SELECT data FROM twiggy_state WHERE id = 1');
  return res.rows.length ? normalize(res.rows[0].data) : null;
}

async function initDb(): Promise<DB> {
  if (!pool) return loadDb();
  try {
    const loaded = await loadFromPostgres();
    PG_CONNECTED = true;
    if (loaded) {
      console.log('[store] loaded data from Postgres');
      return loaded;
    }
    console.log('[store] Postgres table is empty, starting fresh');
    return structuredClone(EMPTY_DB);
  } catch (err) {
    PG_CONNECTED = false;
    console.warn('[store] could not load from Postgres; keeping data in memory only, not writing to Postgres:', (err as Error).message);
    return structuredClone(EMPTY_DB);
  }
}

export const db: DB = await initDb();

let saveTimer: NodeJS.Timeout | null = null;
let pgWrite: Promise<void> = Promise.resolve();

function saveToPostgres(): Promise<void> {
  if (!pool || !PG_CONNECTED) return Promise.resolve();
  const snapshot = JSON.stringify(db);
  pgWrite = pgWrite
    .then(async () => {
      await pool.query(
        'INSERT INTO twiggy_state (id, data, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
        [snapshot],
      );
    })
    .catch((err: Error) => {
      console.warn('[store] could not write to Postgres:', err.message);
    });
  return pgWrite;
}

export function save(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

export function saveNow(): void {
  if (pool) {
    if (!PG_CONNECTED) {
      console.warn('[store] Postgres not connected; skipping write to avoid overwriting stored data.');
      return;
    }
    void saveToPostgres();
    return;
  }
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const tmp = `${DB_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_PATH);
  } catch (err) {
    console.warn('[store] could not write db file:', (err as Error).message);
  }
}

/** Waits for pending writes to finish (used on shutdown). */
export async function flush(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    saveNow();
  }
  await pgWrite;
  await pool?.end().catch(() => {});
}

export function nextUserId(): string {
  db.counters.user += 1;
  return `u_${db.counters.user}`;
}

export function nextOrderId(): string {
  db.counters.order += 1;
  return `ord_${String(db.counters.order).padStart(4, '0')}`;
}

export function findUserById(id: string): User | undefined {
  return db.users.find((u) => u.id === id);
}

export function findUserByEmail(email: string): User | undefined {
  const e = email.trim().toLowerCase();
  return db.users.find((u) => u.email === e);
}

export function findOrder(id: string): Order | undefined {
  return db.orders.find((o) => o.id === id);
}

export function findConfirmation(id: string): Confirmation | undefined {
  return db.confirmations.find((c) => c.id === id);
}

export function createConfirmation(userId: string, cartHash: string, restaurantId: string, total: number, ttlMs: number): Confirmation {
  const now = Date.now();
  const confirmation: Confirmation = {
    id: `cfm_${randomBytes(8).toString('hex')}`,
    user_id: userId,
    cart_hash: cartHash,
    restaurant_id: restaurantId,
    total,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlMs).toISOString(),
    used: false,
  };
  db.confirmations.push(confirmation);
  save();
  return confirmation;
}
