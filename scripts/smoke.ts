/**
 * End-to-end smoke test for the Commerce API.
 * Starts the Express app on an ephemeral port, then exercises auth, search, ETA,
 * guardrails, confirmation flow, orders, simulator and cancellation.
 *
 * Run: npm run smoke
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

// Use a separate DB file so this check never touches the running app's data.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.DB_PATH = process.env.SMOKE_DB_PATH ?? path.join(ROOT, 'server-data', 'smoke-api-db.json');

const { app } = await import('../src/app.js');
const { dishes, restaurantById } = await import('../src/data.js');
const { startSimulator, latestOrder } = await import('../src/orders.js');
const { db, saveNow } = await import('../src/store.js');

const server = app.listen(0, '127.0.0.1');
startSimulator(200);
let base = '';

let passed = 0;
let failed = 0;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as any;
  return { status: res.status, json };
}

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name}: ${(err as Error).message}`);
  }
}

async function evalToken(profile: Record<string, unknown>) {
  const r = await call('POST', '/api/eval/token', undefined, profile);
  assert.equal(r.status, 200, `eval token status ${r.status}: ${JSON.stringify(r.json)}`);
  assert.deepEqual(Object.keys(r.json), ['token'], 'eval token response must only contain token');
  assert.ok(r.json.token, 'token missing');
  return r.json.token as string;
}

async function main() {
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.log('Twiggy Commerce API smoke test');

  await test('health and meta', async () => {
    const health = await call('GET', '/health');
    assert.equal(health.status, 200);
    const meta = await call('GET', '/api/meta');
    assert.equal(meta.json.cities.length, 6);
    assert.equal(meta.json.high_value_limit, 2000);
  });

  await test('auth: email + password signup, bcrypt hash, duplicate rejected, login', async () => {
    const email = `smoke-${Date.now()}@test.dev`;
    const signup = await call('POST', '/api/auth/signup', undefined, {
      email,
      password: 'secret123',
      city: 'Pune',
      diet: 'veg',
      allergens: ['peanut'],
      budget: 450,
    });
    assert.equal(signup.status, 201);
    const token = signup.json.token;
    assert.equal(signup.json.user.diet, 'veg');
    assert.deepEqual(signup.json.user.allergens, ['peanut']);
    assert.equal(signup.json.user.city, 'Pune');
    assert.equal(signup.json.user.password_hash, undefined);
    assert.equal(signup.json.user.password_salt, undefined);

    // Password is stored as a bcrypt hash, never as plain text.
    const stored = db.users.find((u) => u.email === email)!;
    assert.ok(stored, 'user not stored');
    assert.match(stored.password_hash, /^\$2[aby]\$\d\d\$/, 'password is not a bcrypt hash');
    assert.notEqual(stored.password_hash, 'secret123');
    assert.ok(!stored.password_hash.includes('secret123'));

    // Duplicate email is rejected, also in a different letter case.
    const dup = await call('POST', '/api/auth/signup', undefined, { email, password: 'another123' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'EMAIL_TAKEN');
    const dupCase = await call('POST', '/api/auth/signup', undefined, { email: email.toUpperCase(), password: 'another123' });
    assert.equal(dupCase.status, 409);

    // Weak password is rejected.
    const weak = await call('POST', '/api/auth/signup', undefined, { email: `weak-${Date.now()}@test.dev`, password: '123' });
    assert.equal(weak.status, 400);

    // Login with the right password works; wrong password and unknown email fail.
    const login = await call('POST', '/api/auth/login', undefined, { email, password: 'secret123' });
    assert.equal(login.status, 200);
    assert.ok(login.json.token);
    const badLogin = await call('POST', '/api/auth/login', undefined, { email, password: 'wrong' });
    assert.equal(badLogin.status, 401);
    const noUser = await call('POST', '/api/auth/login', undefined, { email: `nobody-${Date.now()}@test.dev`, password: 'secret123' });
    assert.equal(noUser.status, 401);

    const me = await call('GET', '/api/me', token);
    assert.equal(me.json.user.email, email);
    assert.equal(me.json.user.password_hash, undefined);

    const patch = await call('PATCH', '/api/me', token, { budget: 600, allergens: ['peanut', 'dairy'] });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.user.budget, 600);
    assert.deepEqual(patch.json.user.allergens, ['dairy', 'peanut']);

    const noAuth = await call('GET', '/api/me');
    assert.equal(noAuth.status, 401);
    const badAuth = await call('GET', '/api/me', 'not-a-token');
    assert.equal(badAuth.status, 401);
  });

  await test('eval token: no login, fresh user with profile, usable as MCP bearer token', async () => {
    const r1 = await call('POST', '/api/eval/token', undefined, {
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Pune',
      budget: 450,
    });
    assert.equal(r1.status, 200, JSON.stringify(r1.json));
    assert.deepEqual(Object.keys(r1.json), ['token']);
    assert.equal(typeof r1.json.token, 'string');
    const token = r1.json.token as string;

    // The fresh user has the requested profile.
    const me = await call('GET', '/api/me', token);
    assert.equal(me.status, 200);
    assert.match(me.json.user.email, /^eval-/);
    assert.equal(me.json.user.diet, 'veg');
    assert.deepEqual(me.json.user.allergens, ['peanut']);
    assert.equal(me.json.user.city, 'Pune');
    assert.equal(me.json.user.budget, 450);

    // A second call creates another fresh user with its own empty cart.
    const r2 = await call('POST', '/api/eval/token', undefined, {
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 300,
    });
    assert.equal(r2.status, 200);
    assert.notEqual(r2.json.token, token);
    const cart2 = await call('GET', '/api/cart', r2.json.token);
    assert.equal(cart2.json.items.length, 0);

    // Bad profile values are rejected.
    const badDiet = await call('POST', '/api/eval/token', undefined, { diet: 'keto' });
    assert.equal(badDiet.status, 400);
    const badCity = await call('POST', '/api/eval/token', undefined, { city: 'Atlantis' });
    assert.equal(badCity.status, 400);

    // The token works on the MCP endpoint. Without a token, /mcp returns 401.
    const initParams = {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'twiggy-smoke', version: '1.0.0' },
    };
    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initParams }),
    });
    assert.equal(mcpRes.status, 200, 'MCP initialize with eval token failed');
    const mcpJson = (await mcpRes.json()) as any;
    assert.ok(mcpJson.result, `MCP initialize returned no result: ${JSON.stringify(mcpJson).slice(0, 300)}`);
    assert.ok(mcpJson.result.serverInfo, 'MCP initialize has no serverInfo');
    const unauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(unauth.status, 401);
  });

  await test('user isolation: cannot see another user\'s cart or orders', async () => {
    const mk = async (tag: string) => {
      const r = await call('POST', '/api/auth/signup', undefined, {
        email: `iso-${tag}-${Date.now()}@test.dev`,
        password: 'secret123',
        city: 'Bengaluru',
        diet: 'nonveg',
        allergens: [],
      });
      assert.equal(r.status, 201);
      return r.json.token as string;
    };
    const alice = await mk('a');
    const bob = await mk('b');
    const dish = dishes.find((d) => d.restaurant_id === 'R001')!;

    // Alice fills her cart and previews an order.
    assert.equal((await call('POST', '/api/cart/items', alice, { dish_id: dish.id, qty: 2 })).status, 200);
    const preview = await call('POST', '/api/orders/preview', alice);
    assert.equal(preview.status, 200);

    // Bob's cart is empty: he cannot see Alice's cart.
    const bobCart = await call('GET', '/api/cart', bob);
    assert.equal(bobCart.status, 200);
    assert.equal(bobCart.json.items.length, 0);
    assert.equal(bobCart.json.restaurant, null);
    assert.equal(bobCart.json.total, 0);

    // Bob cannot use Alice's confirmation id.
    const stolen = await call('POST', '/api/orders', bob, { confirmation_id: preview.json.confirmation_id });
    assert.equal(stolen.status, 400);
    assert.equal(stolen.json.error.code, 'INVALID_CONFIRMATION');

    // Alice places her order.
    const placed = await call('POST', '/api/orders', alice, { confirmation_id: preview.json.confirmation_id });
    assert.equal(placed.status, 201);
    const orderId = placed.json.id as string;

    // Bob cannot list, open, track or cancel Alice's order.
    const bobOrders = await call('GET', '/api/orders', bob);
    assert.equal(bobOrders.status, 200);
    assert.ok(!bobOrders.json.orders.some((o: { id: string }) => o.id === orderId), "Bob can see Alice's order");
    assert.equal(bobOrders.json.count, 0);
    const bobTrack = await call('GET', `/api/orders/${orderId}`, bob);
    assert.equal(bobTrack.status, 404);
    const bobCancel = await call('POST', `/api/orders/${orderId}/cancel`, bob, { reason: 'not mine' });
    assert.equal(bobCancel.status, 404);

    // Alice still sees her own order and Bob's list stays empty.
    const aliceTrack = await call('GET', `/api/orders/${orderId}`, alice);
    assert.equal(aliceTrack.status, 200);
    assert.equal(aliceTrack.json.id, orderId);
    assert.equal((await call('GET', '/api/orders', bob)).json.orders.length, 0);
  });

  await test('eval token creates isolated fresh users', async () => {
    const a = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 300 });
    const b = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 300 });
    assert.notEqual(a, b);
    const cartA = await call('GET', '/api/cart', a);
    assert.equal(cartA.status, 200);
    assert.equal(cartA.json.items.length, 0);
  });

  await test('search filters: city, cuisine, veg, rating, open, ETA', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const res = await call('GET', '/api/restaurants?city=Bengaluru&cuisine=South%20Indian&min_rating=4&open_only=true', token);
    assert.equal(res.status, 200);
    assert.ok(res.json.restaurants.length > 0);
    for (const r of res.json.restaurants) {
      assert.equal(r.city, 'Bengaluru');
      assert.equal(r.cuisine, 'South Indian');
      assert.ok(r.rating >= 4);
      assert.equal(r.is_open, true);
      assert.ok(r.eta_minutes > 0);
    }
    const eta = await call('GET', '/api/restaurants?max_eta=15&sort=eta', token);
    for (const r of eta.json.restaurants) assert.ok(r.eta_minutes <= 15, `eta ${r.eta_minutes} > 15`);

    const dishesRes = await call('GET', '/api/dishes?max_price=100&max_eta=20&min_rating=4&sort=price', token);
    assert.ok(dishesRes.json.dishes.length > 0);
    for (const d of dishesRes.json.dishes) {
      assert.equal(d.city, 'Bengaluru', 'dishes search must default to the user city');
      assert.equal(d.veg_type, 'veg');
      assert.ok(d.price <= 100);
      assert.ok(d.eta_minutes <= 20);
      assert.ok(d.rating >= 4);
    }
  });

  await test('menu respects diet and allergens; get_menu R001', async () => {
    const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const menu = await call('GET', '/api/restaurants/R001/menu', token);
    assert.equal(menu.status, 200);
    assert.equal(menu.json.restaurant.id, 'R001');
    assert.ok(menu.json.items.length > 0);
    for (const d of menu.json.items) {
      assert.equal(d.veg_type, 'veg');
      assert.ok(!d.allergens.includes('peanut'));
      assert.equal(d.eta_minutes, d.prep_minutes + menu.json.restaurant.travel_minutes);
    }
  });

  await test('guardrail: diet and allergen conflicts are rejected in code', async () => {
    const vegToken = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const nonvegDish = dishes.find((d) => d.veg_type === 'nonveg')!;
    const r1 = await call('POST', '/api/cart/items', vegToken, { dish_id: nonvegDish.id });
    assert.equal(r1.status, 422);
    assert.equal(r1.json.error.code, 'DIET_CONFLICT');

    const peanutDish = dishes.find((d) => d.allergens.includes('peanut'))!;
    const allergyToken = await evalToken({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' });
    const r2 = await call('POST', '/api/cart/items', allergyToken, { dish_id: peanutDish.id });
    assert.equal(r2.status, 422);
    assert.equal(r2.json.error.code, 'ALLERGEN_CONFLICT');

    const jainToken = await evalToken({ diet: 'jain', allergens: [], city: 'Bengaluru' });
    const nonJainVeg = dishes.find((d) => d.veg_type === 'veg' && !d.jain_friendly)!;
    const r3 = await call('POST', '/api/cart/items', jainToken, { dish_id: nonJainVeg.id });
    assert.equal(r3.status, 422);
    assert.equal(r3.json.error.code, 'DIET_CONFLICT');
  });

  await test('closed restaurant cannot take items or orders', async () => {
    const closed = [...restaurantById.values()].find((r) => !r.is_open)!;
    const dish = dishes.find((d) => d.restaurant_id === closed.id)!;
    const token = await evalToken({ diet: 'nonveg', allergens: [], city: closed.city });
    const r = await call('POST', '/api/cart/items', token, { dish_id: dish.id });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'RESTAURANT_CLOSED');
  });

  await test('cart lifecycle + single-restaurant rule', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const r001 = dishes.filter((d) => d.restaurant_id === 'R001');
    const r002 = dishes.find((d) => d.restaurant_id === 'R002')!;
    const add = await call('POST', '/api/cart/items', token, { dish_id: r001[0].id, qty: 2 });
    assert.equal(add.status, 200);
    assert.equal(add.json.item_count, 2);
    assert.equal(add.json.total, r001[0].price * 2);

    const mismatch = await call('POST', '/api/cart/items', token, { dish_id: r002.id });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.error.code, 'CART_RESTAURANT_MISMATCH');

    const upd = await call('PATCH', `/api/cart/items/${r001[0].id}`, token, { qty: 1 });
    assert.equal(upd.json.item_count, 1);
    const del = await call('DELETE', `/api/cart/items/${r001[0].id}`, token);
    assert.equal(del.json.items.length, 0);
    assert.equal(del.json.restaurant, null);
  });

  await test('checkout requires a fresh preview after address or price changes', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const dish = dishes.find((d) => d.restaurant_id === 'R001')!;
    await call('POST', '/api/cart/items', token, { dish_id: dish.id });
    const preview = () => call('POST', '/api/orders/preview', token);
    const place = (confirmation_id: string) => call('POST', '/api/orders', token, { confirmation_id });

    const first = await preview();
    const update = await call('PATCH', '/api/me', token, { address: '42 New Street' });
    assert.equal(update.status, 200);
    assert.equal((await place(first.json.confirmation_id)).json.error.code, 'CONFIRMATION_STALE');

    const second = await preview();
    const originalPrice = dish.price;
    try {
      dish.price += 10;
      assert.equal((await place(second.json.confirmation_id)).json.error.code, 'CONFIRMATION_STALE');
      const fresh = await preview();
      const placed = await place(fresh.json.confirmation_id);
      assert.equal(placed.status, 201);
      assert.equal(placed.json.address.line, '42 New Street');
      assert.equal(placed.json.total, fresh.json.total);
    } finally {
      dish.price = originalPrice;
    }
  });

  await test('confirmation flow: no confirmation / bad / reused / stale', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const dish = dishes.find((d) => d.restaurant_id === 'R001')!;
    await call('POST', '/api/cart/items', token, { dish_id: dish.id });

    const noCfm = await call('POST', '/api/orders', token, {});
    assert.equal(noCfm.status, 400);

    const badCfm = await call('POST', '/api/orders', token, { confirmation_id: 'cfm_fake' });
    assert.equal(badCfm.status, 400);
    assert.equal(badCfm.json.error.code, 'INVALID_CONFIRMATION');

    const preview = await call('POST', '/api/orders/preview', token);
    assert.equal(preview.status, 200);
    const cfm = preview.json.confirmation_id;
    assert.match(cfm, /^cfm_/);

    // Another user cannot use this confirmation id.
    const other = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const stolen = await call('POST', '/api/orders', other, { confirmation_id: cfm });
    assert.equal(stolen.status, 400);

    // Cart change after preview makes the confirmation stale.
    await call('POST', '/api/cart/items', token, { dish_id: dish.id, qty: 1 });
    const stale = await call('POST', '/api/orders', token, { confirmation_id: cfm });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, 'CONFIRMATION_STALE');

    // Fresh preview, place, then reuse fails.
    const preview2 = await call('POST', '/api/orders/preview', token);
    const placed = await call('POST', '/api/orders', token, { confirmation_id: preview2.json.confirmation_id });
    assert.equal(placed.status, 201);
    assert.equal(placed.json.status, 'PLACED');
    assert.equal(placed.json.id.startsWith('ord_'), true);

    const reuse = await call('POST', '/api/orders', token, { confirmation_id: preview2.json.confirmation_id });
    assert.equal(reuse.status, 409);
    assert.equal(reuse.json.error.code, 'CONFIRMATION_USED');

    const cart = await call('GET', '/api/cart', token);
    assert.equal(cart.json.items.length, 0);

    // Per-user isolation: other user cannot track the order.
    const trackOther = await call('GET', `/api/orders/${placed.json.id}`, other);
    assert.equal(trackOther.status, 404);

    // Simulate crossing the delivery deadline between timer ticks.
    const order = db.orders.find((o) => o.id === placed.json.id)!;
    const owner = db.users.find((u) => u.id === order.user_id)!;
    order.placed_at = new Date(0).toISOString();
    assert.throws(() => latestOrder(owner, true), { code: 'ORDER_NOT_FOUND' });
    assert.equal(latestOrder(owner).status, 'DELIVERED');
  });

  await test('high-value orders above 2000 need explicit confirmation', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 400 });
    const dish = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg' && d.price > 50)!;
    const qty = Math.min(50, Math.ceil(2001 / dish.price));
    await call('POST', '/api/cart/items', token, { dish_id: dish.id, qty });
    const preview = await call('POST', '/api/orders/preview', token);
    assert.equal(preview.status, 200);
    assert.ok(preview.json.total > 2000);
    assert.equal(preview.json.requires_high_value_confirmation, true);

    const blocked = await call('POST', '/api/orders', token, { confirmation_id: preview.json.confirmation_id });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error.code, 'HIGH_VALUE_CONFIRMATION_REQUIRED');

    const placed = await call('POST', '/api/orders', token, {
      confirmation_id: preview.json.confirmation_id,
      confirm_high_value: true,
    });
    assert.equal(placed.status, 201);
    assert.ok(placed.json.total > 2000);
  });

  await test('order lifecycle simulator and cancellation', async () => {
    // SIM_SPEED comes from env (default 2): DELIVERED at 30s / 2 = 15s. Use a fast local env check.
    const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const dish = dishes.find((d) => d.restaurant_id === 'R001')!;
    await call('POST', '/api/cart/items', token, { dish_id: dish.id });
    const preview = await call('POST', '/api/orders/preview', token);
    const placed = await call('POST', '/api/orders', token, { confirmation_id: preview.json.confirmation_id });
    assert.equal(placed.json.status, 'PLACED');

    const cancel = await call('POST', `/api/orders/${placed.json.id}/cancel`, token, { reason: 'changed mind' });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.status, 'CANCELLED');
    assert.equal(cancel.json.status_index, -1);

    const cancelAgain = await call('POST', `/api/orders/${placed.json.id}/cancel`, token);
    assert.equal(cancelAgain.status, 409);

    // Second order advances through the simulator.
    await call('POST', '/api/cart/items', token, { dish_id: dish.id });
    const p2 = await call('POST', '/api/orders/preview', token);
    const o2 = await call('POST', '/api/orders', token, { confirmation_id: p2.json.confirmation_id });
    const seen = new Set<string>([o2.json.status]);
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const t = await call('GET', `/api/orders/${o2.json.id}`, token);
      seen.add(t.json.status);
      if (t.json.status === 'DELIVERED') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(seen.has('ACCEPTED') || seen.has('PREPARING') || seen.has('DELIVERED'), `statuses seen: ${[...seen].join(',')}`);
    const final = await call('GET', `/api/orders/${o2.json.id}`, token);
    const statuses = final.json.timeline.map((e: { status: string }) => e.status);
    assert.deepEqual(statuses, ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch((err) => {
    console.error(err);
    failed++;
  })
  .finally(() => {
    saveNow();
    server.close();
    process.exit(failed ? 1 : 0);
  });
