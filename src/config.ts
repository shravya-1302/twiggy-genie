import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATASET_DIR = process.env.DATASET_DIR ?? path.join(ROOT_DIR, 'dataset');
export const DB_PATH = process.env.DB_PATH ?? path.join(ROOT_DIR, 'server-data', 'db.json');
/** Neon/Postgres connection string. When set, data is stored in Postgres instead of the JSON file. */
export const DATABASE_URL = process.env.DATABASE_URL?.trim() || undefined;

function positiveInt(key: string, fallback: number): number {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

const isProd = process.env.NODE_ENV === 'production';
// TWIGGY_PORT wins locally (some shells pre-set PORT for other tools); PORT is used on hosting platforms.
export const PORT = positiveInt(isProd && process.env.TWIGGY_PORT === undefined ? 'PORT' : 'TWIGGY_PORT', 4000);
if (PORT > 65535) throw new Error('Server port must be at most 65535');
export const HOST = process.env.HOST ?? (isProd ? '0.0.0.0' : '127.0.0.1');

const secret = process.env.TOKEN_SECRET;
if (isProd && !secret?.trim()) throw new Error('TOKEN_SECRET is required in production');
export const TOKEN_SECRET = secret?.trim() ? secret : randomBytes(32).toString('hex');
export const TOKEN_TTL_DAYS = positiveInt('TOKEN_TTL_DAYS', 30);

/** Order simulator speed multiplier. 2 = twice as fast. */
export const SIM_SPEED = Number(process.env.SIM_SPEED ?? 2);
if (!Number.isFinite(SIM_SPEED) || SIM_SPEED < 0.1) throw new Error('SIM_SPEED must be at least 0.1');

export const CONFIRMATION_TTL_MS = positiveInt('CONFIRMATION_TTL_MS', 15 * 60 * 1000);
export const HIGH_VALUE_LIMIT = positiveInt('HIGH_VALUE_LIMIT', 2000);
export const TRAVEL_SPEED_KMH = positiveInt('TRAVEL_SPEED_KMH', 22);
export const MAX_ITEM_QTY = positiveInt('MAX_ITEM_QTY', 50);

/** Used when a request does not include a city, diet or budget. */
export const DEFAULT_CITY = process.env.DEFAULT_CITY?.trim() || 'Bengaluru';
export const DEFAULT_DIET = (process.env.DEFAULT_DIET?.trim() || 'nonveg') as 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export const DEFAULT_BUDGET = positiveInt('DEFAULT_BUDGET', 500);

/** Delivery fee and tax are 0 in this version (total = subtotal). */
export const DELIVERY_FEE = 0;
export const TAX_RATE = 0;

/** Maximum LLM/tool steps in one chat turn. */
export const MAX_AGENT_STEPS = positiveInt('MAX_AGENT_STEPS', 16);
