import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATASET_DIR = process.env.DATASET_DIR ?? path.join(ROOT_DIR, 'dataset');
export const DB_PATH = process.env.DB_PATH ?? path.join(ROOT_DIR, 'server-data', 'db.json');

const isProd = process.env.NODE_ENV === 'production';
// TWIGGY_PORT wins locally (some shells pre-set PORT for other tools); PORT is used on hosting platforms.
export const PORT = Number(process.env.TWIGGY_PORT ?? (isProd ? process.env.PORT : undefined) ?? 4000);
export const HOST = process.env.HOST ?? (isProd ? '0.0.0.0' : '127.0.0.1');

export const TOKEN_SECRET = process.env.TOKEN_SECRET ?? 'twiggy-dev-token-secret-change-me';
export const TOKEN_TTL_DAYS = 30;

/** Order simulator speed multiplier. 2 = twice as fast. */
export const SIM_SPEED = Math.max(0.1, Number(process.env.SIM_SPEED ?? 2));

export const CONFIRMATION_TTL_MS = Number(process.env.CONFIRMATION_TTL_MS ?? 15 * 60 * 1000);
export const HIGH_VALUE_LIMIT = 2000;
export const TRAVEL_SPEED_KMH = 22;
export const MAX_ITEM_QTY = 50;

/** Used when a request does not include a city or budget. */
export const DEFAULT_CITY = 'Bengaluru';
export const DEFAULT_BUDGET = 500;

/** Delivery fee and tax are 0 in this version (total = subtotal). */
export const DELIVERY_FEE = 0;
export const TAX_RATE = 0;

/** Maximum LLM/tool steps in one chat turn. */
export const MAX_AGENT_STEPS = 16;
