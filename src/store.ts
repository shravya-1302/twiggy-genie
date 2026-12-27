import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DB_PATH } from './config.js';
import type { Confirmation, DB, Order, User } from './types.js';

const EMPTY_DB: DB = { users: [], carts: [], orders: [], confirmations: [], counters: { user: 0, order: 0 } };
/** Writes are batched for this many milliseconds to avoid a disk write per change. */
const SAVE_DEBOUNCE_MS = 75;

function loadDb(): DB {
  try {
    if (fs.existsSync(DB_PATH)) {
      const raw = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')) as Partial<DB>;
      return {
        users: raw.users ?? [],
        carts: raw.carts ?? [],
        orders: raw.orders ?? [],
        confirmations: raw.confirmations ?? [],
        counters: raw.counters ?? { user: 0, order: 0 },
      };
    }
  } catch (err) {
    console.warn('[store] could not read db file, starting fresh:', (err as Error).message);
  }
  return structuredClone(EMPTY_DB);
}

export const db: DB = loadDb();

let saveTimer: NodeJS.Timeout | null = null;

export function save(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

export function saveNow(): void {
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const tmp = `${DB_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_PATH);
  } catch (err) {
    console.warn('[store] could not write db file:', (err as Error).message);
  }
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

