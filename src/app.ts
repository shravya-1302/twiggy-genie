import { randomBytes } from 'node:crypto';
import path from 'node:path';
import cors from 'cors';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { ZodError, z } from 'zod';
import {
  currentUser,
  hashPassword,
  issueToken,
  publicUser,
  requireAuth,
  verifyPassword,
} from './auth.js';
import { addToCart, cartSummary, clearCart, removeCartItem, updateCartItem } from './cart.js';
import {
  ALLERGENS,
  CITIES,
  CUISINES,
  canonicalCity,
  defaultAddress,
} from './data.js';
import { ApiError } from './errors.js';
import { getDishForUser, getMenu, getRestaurantWithEta, searchDishes, searchRestaurants } from './catalog.js';
import { CONFIRMATION_TTL_MS, DEFAULT_BUDGET, DEFAULT_CITY, DEFAULT_DIET, HIGH_VALUE_LIMIT, ROOT_DIR, SIM_SPEED } from './config.js';
import { cancelOrder, listOrders, ORDER_STATUSES, placeOrder, previewOrder, trackOrder } from './orders.js';
import { mcpHandler } from './mcp.js';
import { runChat, type Emit } from './agent/genie.js';
import { genieStatus } from './agent/providers.js';
import { DIETS, normalizeAllergens, normalizeDiet } from './rules.js';
import { db, findUserByEmail, nextUserId, save, STORE_KIND, PG_CONNECTED } from './store.js';
import type { Address, User } from './types.js';

export const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const h = (fn: (req: Request, res: Response) => unknown): RequestHandler => (req, res, next) => {
  Promise.resolve(fn(req, res)).catch(next);
};

const qstr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const qnum = (v: unknown): number | undefined => {
  const s = qstr(v);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};
const qbool = (v: unknown): boolean | undefined => {
  const s = qstr(v);
  if (s === undefined) return undefined;
  return ['true', '1', 'yes'].includes(s.toLowerCase());
};
const qlist = (v: unknown): string[] | undefined => {
  if (v === undefined) return undefined;
  const arr = Array.isArray(v) ? v : [v];
  const out = arr.flatMap((x) => (typeof x === 'string' ? x.split(',') : [])).map((s) => s.trim()).filter(Boolean);
  return out.length ? out : undefined;
};

function resolveCity(input: unknown, fallback = DEFAULT_CITY): string {
  if (input === undefined || input === null || input === '') return fallback;
  const city = canonicalCity(typeof input === 'string' ? input : undefined);
  if (!city) throw new ApiError(400, 'INVALID_CITY', `Unknown city. Supported cities: ${CITIES.join(', ')}.`);
  return city;
}

function resolveDiet(input: unknown, fallback: User['diet'] = DEFAULT_DIET): User['diet'] {
  if (input === undefined || input === null || input === '') return fallback;
  const diet = normalizeDiet(input);
  if (!diet) throw new ApiError(400, 'INVALID_DIET', `Diet must be one of: ${DIETS.join(', ')}.`);
  return diet;
}

function resolveBudget(input: unknown, fallback = DEFAULT_BUDGET): number {
  if (input === undefined || input === null || input === '') return fallback;
  const n = Number(input);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, 'INVALID_BUDGET', 'Budget must be a non-negative number.');
  return n;
}

function buildAddress(
  city: string,
  input: unknown,
  base?: Address,
): Address {
  const fallback = base ?? defaultAddress(city);
  let address: Address = { ...fallback, city };

  if (typeof input === 'string') {
    address.line = input.trim() || fallback.line;
  } else if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    if (typeof obj.line === 'string' && obj.line.trim()) address.line = obj.line.trim();
    if (typeof obj.city === 'string' && obj.city.trim()) {
      const c = canonicalCity(obj.city);
      if (!c) throw new ApiError(400, 'INVALID_CITY', `Unknown city. Supported cities: ${CITIES.join(', ')}.`);
      address.city = c;
      if (base) Object.assign(address, defaultAddress(c), { line: address.line });
    }
    if (typeof obj.lat === 'number' && Number.isFinite(obj.lat) && typeof obj.lng === 'number' && Number.isFinite(obj.lng)) {
      address.lat = obj.lat;
      address.lng = obj.lng;
    }
  }
  return address;
}

function createUser(input: {
  email: string;
  password: string;
  name?: string;
  city: string;
  address?: Address;
  diet: User['diet'];
  allergens: string[];
  budget: number;
  isEval: boolean;
}): User {
  const email = input.email.trim().toLowerCase();
  const user: User = {
    id: nextUserId(),
    email,
    name: input.name?.trim() || email.split('@')[0],
    password_hash: hashPassword(input.password),
    city: input.city,
    address: input.address ?? defaultAddress(input.city),
    diet: input.diet,
    allergens: input.allergens,
    budget: input.budget,
    is_eval: input.isEval,
    created_at: new Date().toISOString(),
  };
  db.users.push(user);
  save();
  return user;
}

// ---------------------------------------------------------------- meta / health

app.get('/', (_req, res) => {
  res.json({
    service: 'twiggy-commerce-api',
    version: '1.0.0',
    endpoints: [
      'POST /api/auth/signup',
      'POST /api/auth/login',
      'GET /api/me',
      'PATCH /api/me',
      'POST /api/eval/token',
      'GET /api/restaurants',
      'GET /api/restaurants/:id',
      'GET /api/restaurants/:id/menu',
      'GET /api/dishes',
      'GET /api/dishes/:id',
      'GET /api/cart',
      'POST /api/cart/items',
      'PATCH /api/cart/items/:dishId',
      'DELETE /api/cart/items/:dishId',
      'DELETE /api/cart',
      'POST /api/orders/preview',
      'POST /api/orders',
      'GET /api/orders',
      'GET /api/orders/:id',
      'POST /api/orders/:id/cancel',
      'POST /mcp (Streamable HTTP MCP server, bearer token required)',
      'POST /api/chat (Genie agent, SSE stream)',
      'GET /api/genie/status',
    ],
    mcp_endpoint: '/mcp',
    genie_app: '/genie/',
  });
});

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', store: STORE_KIND, db_connected: STORE_KIND === 'file' ? true : PG_CONNECTED, users: db.users.length, orders: db.orders.length });
});

app.get('/api/meta', (_req, res) => {
  res.json({
    cities: CITIES,
    default_city: DEFAULT_CITY,
    default_diet: DEFAULT_DIET,
    default_budget: DEFAULT_BUDGET,
    cuisines: CUISINES,
    allergens: ALLERGENS,
    diets: DIETS,
    high_value_limit: HIGH_VALUE_LIMIT,
    confirmation_ttl_minutes: Math.round(CONFIRMATION_TTL_MS / 60000),
    simulator_speed: SIM_SPEED,
    order_statuses: ORDER_STATUSES,
  });
});

// ---------------------------------------------------------------- auth

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().max(80).optional(),
  city: z.string().optional(),
  address: z.union([
    z.string(),
    z.object({
      line: z.string().optional(),
      city: z.string().optional(),
      lat: z.number().optional(),
      lng: z.number().optional(),
    }),
  ]).optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  budget: z.number().optional(),
});

app.post(
  '/api/auth/signup',
  h((req, res) => {
    const body = signupSchema.parse(req.body ?? {});
    if (findUserByEmail(body.email)) {
      throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.');
    }
    const city = resolveCity(body.city);
    const diet = resolveDiet(body.diet);
    const allergens = normalizeAllergens(body.allergens ?? []);
    const budget = resolveBudget(body.budget);
    const address = buildAddress(city, body.address);
    const user = createUser({
      email: body.email,
      password: body.password,
      name: body.name,
      city,
      address,
      diet,
      allergens,
      budget,
      isEval: false,
    });
    res.status(201).json({ token: issueToken(user.id), user: publicUser(user) });
  }),
);

app.post(
  '/api/auth/login',
  h((req, res) => {
    const body = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body ?? {});
    const user = findUserByEmail(body.email);
    if (!user || !verifyPassword(body.password, user.password_hash)) {
      throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
    }
    res.json({ token: issueToken(user.id), user: publicUser(user) });
  }),
);


app.get(
  '/api/me',
  requireAuth,
  h((_req, res) => {
    res.json({ user: publicUser(currentUser(res)) });
  }),
);

app.patch(
  '/api/me',
  requireAuth,
  h((req, res) => {
    const user = currentUser(res);
    const body = req.body ?? {};
    const schema = z.object({
      name: z.string().min(1).max(80).optional(),
      city: z.string().optional(),
      address: z.union([
        z.string(),
        z.object({
          line: z.string().optional(),
          city: z.string().optional(),
          lat: z.number().optional(),
          lng: z.number().optional(),
        }),
      ]).optional(),
      diet: z.string().optional(),
      allergens: z.array(z.string()).optional(),
      budget: z.number().nonnegative().optional(),
    });
    const parsed = schema.parse(body);

    if (parsed.name !== undefined) user.name = parsed.name.trim();
    if (parsed.city !== undefined) {
      const city = resolveCity(parsed.city, user.city);
      user.city = city;
      // New city resets coordinates to that city's default unless an explicit address is also given.
      user.address = defaultAddress(city);
    }
    if (parsed.address !== undefined) {
      user.address = buildAddress(user.city, parsed.address, user.address);
      user.city = user.address.city;
    }
    if (parsed.diet !== undefined) user.diet = resolveDiet(parsed.diet, user.diet);
    if (parsed.allergens !== undefined) user.allergens = normalizeAllergens(parsed.allergens);
    if (parsed.budget !== undefined) user.budget = resolveBudget(parsed.budget, user.budget);

    save();
    res.json({ user: publicUser(user) });
  }),
);

/**
 * Creates a fresh user with the given profile and returns { "token": "..." } (usable as MCP bearer token).
 * Accepts { diet, allergens, city, budget } directly, and also { profile: { ... } } for older callers.
 * No login is needed.
 */
app.post(
  '/api/eval/token',
  h((req, res) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const profile = raw.profile && typeof raw.profile === 'object' ? (raw.profile as Record<string, unknown>) : raw;
    const city = resolveCity(profile.city);
    const diet = resolveDiet(profile.diet);
    const allergens = normalizeAllergens(profile.allergens ?? []);
    const budget = resolveBudget(profile.budget);
    const id = nextUserId();
    const email = `eval-${id}-${randomBytes(3).toString('hex')}@twiggy.test`;
    const user = createUser({
      email,
      password: randomBytes(16).toString('hex'),
      name: `Eval ${id}`,
      city,
      diet,
      allergens,
      budget,
      isEval: true,
    });
    res.json({ token: issueToken(user.id) });
  }),
);

// ---------------------------------------------------------------- catalog

app.get(
  '/api/restaurants',
  requireAuth,
  h((req, res) => {
    const user = currentUser(res);
    const q = req.query;
    const result = searchRestaurants(user, {
      city: qstr(q.city),
      cuisine: qstr(q.cuisine),
      q: qstr(q.q),
      min_rating: qnum(q.min_rating) ?? qnum(q.minRating),
      max_eta: qnum(q.max_eta) ?? qnum(q.maxEta),
      open_only: qbool(q.open_only) ?? qbool(q.openOnly),
      allergens: qlist(q.allergens) ?? qlist(q.exclude_allergens),
      max_price: qnum(q.max_price) ?? qnum(q.maxPrice),
      sort: (qstr(q.sort) as 'rating' | 'eta' | 'price' | undefined) ?? undefined,
      limit: qnum(q.limit),
      offset: qnum(q.offset),
    });
    res.json(result);
  }),
);

app.get(
  '/api/restaurants/:id',
  requireAuth,
  h((req, res) => {
    res.json({ restaurant: getRestaurantWithEta(currentUser(res), req.params.id) });
  }),
);

app.get(
  '/api/restaurants/:id/menu',
  requireAuth,
  h((req, res) => {
    const q = req.query;
    const result = getMenu(currentUser(res), req.params.id, {
      q: qstr(q.q),
      max_price: qnum(q.max_price),
      max_eta: qnum(q.max_eta),
      spice_level: qnum(q.spice_level),
      min_spice: qnum(q.min_spice),
      max_spice: qnum(q.max_spice),
      sort: (qstr(q.sort) as 'rating' | 'price' | 'eta' | 'spice' | undefined) ?? undefined,
    });
    res.json(result);
  }),
);

app.get(
  '/api/dishes',
  requireAuth,
  h((req, res) => {
    const q = req.query;
    const result = searchDishes(currentUser(res), {
      city: qstr(q.city),
      restaurant_id: qstr(q.restaurant_id),
      q: qstr(q.q),
      allergens: qlist(q.allergens) ?? qlist(q.exclude_allergens),
      max_price: qnum(q.max_price),
      max_eta: qnum(q.max_eta),
      min_rating: qnum(q.min_rating),
      spice_level: qnum(q.spice_level),
      min_spice: qnum(q.min_spice),
      max_spice: qnum(q.max_spice),
      jain: qbool(q.jain),
      open_only: qbool(q.open_only),
      sort: (qstr(q.sort) as 'rating' | 'price' | 'eta' | 'spice' | undefined) ?? undefined,
      limit: qnum(q.limit),
      offset: qnum(q.offset),
    });
    res.json(result);
  }),
);

app.get(
  '/api/dishes/:id',
  requireAuth,
  h((req, res) => {
    res.json({ dish: getDishForUser(currentUser(res), req.params.id) });
  }),
);

// ---------------------------------------------------------------- cart

app.get(
  '/api/cart',
  requireAuth,
  h((_req, res) => {
    res.json(cartSummary(currentUser(res)));
  }),
);

app.post(
  '/api/cart/items',
  requireAuth,
  h((req, res) => {
    const body = z.object({ dish_id: z.string().min(1), qty: z.number().int().optional() }).parse(req.body ?? {});
    res.json(addToCart(currentUser(res), body.dish_id, body.qty ?? 1));
  }),
);

app.patch(
  '/api/cart/items/:dishId',
  requireAuth,
  h((req, res) => {
    const body = z.object({ qty: z.number().int() }).parse(req.body ?? {});
    res.json(updateCartItem(currentUser(res), req.params.dishId, body.qty));
  }),
);

app.delete(
  '/api/cart/items/:dishId',
  requireAuth,
  h((req, res) => {
    res.json(removeCartItem(currentUser(res), req.params.dishId));
  }),
);

app.delete(
  '/api/cart',
  requireAuth,
  h((_req, res) => {
    res.json(clearCart(currentUser(res)));
  }),
);

// ---------------------------------------------------------------- orders

app.post(
  '/api/orders/preview',
  requireAuth,
  h((_req, res) => {
    res.json(previewOrder(currentUser(res)));
  }),
);

app.post(
  '/api/orders',
  requireAuth,
  h((req, res) => {
    const body = z
      .object({ confirmation_id: z.string().min(1), confirm_high_value: z.boolean().optional() })
      .parse(req.body ?? {});
    const order = placeOrder(currentUser(res), body.confirmation_id, body.confirm_high_value ?? false);
    res.status(201).json(order);
  }),
);

app.get(
  '/api/orders',
  requireAuth,
  h((_req, res) => {
    res.json(listOrders(currentUser(res)));
  }),
);

app.get(
  '/api/orders/:id',
  requireAuth,
  h((req, res) => {
    res.json(trackOrder(currentUser(res), req.params.id));
  }),
);

app.post(
  '/api/orders/:id/cancel',
  requireAuth,
  h((req, res) => {
    const body = (req.body ?? {}) as { reason?: unknown };
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    res.json(cancelOrder(currentUser(res), req.params.id, reason));
  }),
);

// ---------------------------------------------------------------- Genie agent

app.get('/api/genie/status', (_req, res) => {
  res.json(genieStatus());
});

app.post('/api/chat', requireAuth, async (req, res) => {
  const user = currentUser(res);
  const body = (req.body ?? {}) as { message?: unknown; conversation_id?: unknown };
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'message is required.' } });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const emit: Emit = (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15000);
  heartbeat.unref?.();
  try {
    await runChat(user, message, typeof body.conversation_id === 'string' ? body.conversation_id : undefined, emit);
  } catch (err) {
    emit('error', { message: err instanceof Error ? err.message : 'Genie could not complete that request.' });
    emit('done', { error: true });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

// ---------------------------------------------------------------- Genie web app (built React app)

const webDist = path.join(ROOT_DIR, 'web', 'dist');
app.use('/genie', express.static(webDist));
app.get(['/genie', '/genie/'], (_req, res) => {
  res.sendFile(path.join(webDist, 'index.html'));
});

// ---------------------------------------------------------------- MCP endpoint (Streamable HTTP)

app.all('/mcp', (req, res, next) => {
  mcpHandler(req, res).catch(next);
});

// ---------------------------------------------------------------- errors

app.use((_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found.' } });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Invalid request body or query.', details: err.issues },
    });
    return;
  }
  if (err instanceof SyntaxError) {
    res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } });
    return;
  }
  console.error('[api] unexpected error:', err);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong.' } });
});
