/**
 * MCP smoke test: connects to the /mcp Streamable HTTP endpoint with the official MCP client,
 * using a per-user bearer token from POST /api/eval/token.
 *
 * Run: npm run smoke:mcp
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Use a separate DB file so this check never touches the running app's data.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.DB_PATH = process.env.SMOKE_DB_PATH ?? path.join(ROOT, 'server-data', 'smoke-mcp-db.json');

const { app } = await import('../src/app.js');
const { dishes, restaurantById } = await import('../src/data.js');
const { startSimulator } = await import('../src/orders.js');
const { saveNow } = await import('../src/store.js');

const server = app.listen(0, '127.0.0.1');
startSimulator(200);
let base = '';

let passed = 0;
let failed = 0;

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

async function evalToken(profile: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(profile),
  });
  const json = (await res.json()) as { token?: string };
  assert.equal(res.status, 200, 'eval token status');
  assert.ok(json.token);
  return json.token!;
}

interface Session {
  client: Client;
  close: () => Promise<void>;
}

async function connect(token: string): Promise<Session> {
  const client = new Client({ name: 'twiggy-mcp-smoke', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: any };

async function callTool(session: Session, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const res = (await session.client.callTool({ name, arguments: args })) as unknown as ToolResult;
  return res;
}

function payload(res: ToolResult): any {
  return JSON.parse(res.content[0].text);
}

const expectedTools = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
  'get_order_history',
];

async function main() {
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.log('Twiggy MCP smoke test');

  await test('unauthenticated requests get 401', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(res.status, 401);
    const bad = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer bogus',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(bad.status, 401);
    const body = (await bad.json()) as any;
    assert.equal(body.error.code, -32001);
  });

  await test('initialize + tools/list exposes all tools with schemas', async () => {
    const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const s = await connect(token);
    try {
      const { tools } = await s.client.listTools();
      const names = tools.map((t) => t.name);
      for (const name of expectedTools) assert.ok(names.includes(name), `missing tool ${name}`);
      for (const t of tools) {
        assert.ok(t.inputSchema, `${t.name} has no inputSchema`);
        if (expectedTools.includes(t.name)) assert.ok(t.outputSchema, `${t.name} has no outputSchema`);
      }
    } finally {
      await s.close();
    }
  });

  await test('search_restaurants and get_menu respect diet + allergens', async () => {
    const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const s = await connect(token);
    try {
      const search = await callTool(s, 'search_restaurants', { city: 'Bengaluru', limit: 5 });
      assert.ok(!search.isError);
      const data = payload(search);
      assert.ok(data.restaurants.length > 0);
      assert.equal(data.applied.diet, 'veg');
      for (const r of data.restaurants) assert.equal(r.is_open, true);

      const menu = await callTool(s, 'get_menu', { restaurant_id: 'R001' });
      assert.ok(!menu.isError);
      const m = payload(menu);
      assert.equal(m.restaurant.id, 'R001');
      assert.ok(m.items.length > 0);
      for (const d of m.items) {
        assert.equal(d.veg_type, 'veg');
        assert.ok(!d.allergens.includes('peanut'));
      }

      const spice = await callTool(s, 'search_dishes', { max_price: 300, max_eta: 30, min_spice: 3 });
      assert.ok(!spice.isError);
      for (const d of payload(spice).dishes) {
        assert.equal(d.veg_type, 'veg');
        assert.ok(d.price <= 300);
        assert.ok(d.eta_minutes <= 30);
        assert.ok(d.spice_level >= 3);
        assert.ok(!d.allergens.includes('peanut'));
      }
    } finally {
      await s.close();
    }
  });

  await test('guardrails in MCP: allergen, diet and closed restaurant are rejected', async () => {
    const peanutDish = dishes.find((d) => d.allergens.includes('peanut'))!;
    const sPeanut = await connect(await evalToken({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' }));
    try {
      const r = await callTool(sPeanut, 'add_to_cart', { dish_id: peanutDish.id });
      assert.equal(r.isError, true);
      assert.equal(payload(r).error.code, 'ALLERGEN_CONFLICT');
    } finally {
      await sPeanut.close();
    }

    const nonvegDish = dishes.find((d) => d.veg_type === 'nonveg')!;
    const sVeg = await connect(await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' }));
    try {
      const r = await callTool(sVeg, 'add_to_cart', { dish_id: nonvegDish.id });
      assert.equal(r.isError, true);
      assert.equal(payload(r).error.code, 'DIET_CONFLICT');
    } finally {
      await sVeg.close();
    }

    const closed = [...restaurantById.values()].find((r) => !r.is_open)!;
    const closedDish = dishes.find((d) => d.restaurant_id === closed.id)!;
    const sClosed = await connect(await evalToken({ diet: 'nonveg', allergens: [], city: closed.city }));
    try {
      const r = await callTool(sClosed, 'add_to_cart', { dish_id: closedDish.id });
      assert.equal(r.isError, true);
      assert.equal(payload(r).error.code, 'RESTAURANT_CLOSED');
    } finally {
      await sClosed.close();
    }
  });

  await test('confirmation flow: place_order needs a valid unused confirmation id', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const s = await connect(token);
    const other = await connect(await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' }));
    try {
      const dish = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg')!;

      const noCfm = await callTool(s, 'place_order', { confirmation_id: 'cfm_made_up' });
      assert.equal(noCfm.isError, true);
      assert.equal(payload(noCfm).error.code, 'INVALID_CONFIRMATION');

      const add = await callTool(s, 'add_to_cart', { dish_id: dish.id, qty: 2 });
      assert.ok(!add.isError);
      assert.equal(payload(add).item_count, 2);

      const cart = await callTool(s, 'view_cart');
      assert.equal(payload(cart).total, dish.price * 2);

      const preview = await callTool(s, 'preview_order');
      assert.ok(!preview.isError);
      const p = payload(preview);
      assert.match(p.confirmation_id, /^cfm_/);
      assert.equal(p.requires_high_value_confirmation, false);

      // Other user cannot use this confirmation id.
      const stolen = await callTool(other, 'place_order', { confirmation_id: p.confirmation_id });
      assert.equal(stolen.isError, true);
      assert.equal(payload(stolen).error.code, 'INVALID_CONFIRMATION');

      // Missing confirmation id must fail: the server rejects the call (error result or thrown validation error).
      let missingRejected = false;
      try {
        const missing = await callTool(s, 'place_order', {});
        if (missing.isError) missingRejected = true;
        else console.log('      unexpected place_order({}) result:', JSON.stringify(missing).slice(0, 200));
      } catch {
        missingRejected = true;
      }
      assert.ok(missingRejected, 'place_order without confirmation_id must fail');

      const placed = await callTool(s, 'place_order', { confirmation_id: p.confirmation_id });
      assert.ok(!placed.isError, JSON.stringify(placed));
      const order = payload(placed);
      assert.equal(order.status, 'PLACED');
      assert.equal(order.total, dish.price * 2);

      const reuse = await callTool(s, 'place_order', { confirmation_id: p.confirmation_id });
      assert.equal(reuse.isError, true);
      assert.equal(payload(reuse).error.code, 'CONFIRMATION_USED');

      const tracked = await callTool(s, 'track_order', { order_id: order.id });
      assert.ok(!tracked.isError);
      assert.equal(payload(tracked).id, order.id);

      const cancelled = await callTool(s, 'cancel_order', { order_id: order.id, reason: 'smoke test' });
      assert.ok(!cancelled.isError);
      assert.equal(payload(cancelled).status, 'CANCELLED');
    } finally {
      await s.close();
      await other.close();
    }
  });

  await test('high-value order above 2000 needs confirm_high_value', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 300 });
    const s = await connect(token);
    try {
      const dish = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg' && d.price > 50)!;
      const qty = Math.min(50, Math.ceil(2001 / dish.price));
      const add = await callTool(s, 'add_to_cart', { dish_id: dish.id, qty });
      assert.ok(!add.isError);
      const preview = await callTool(s, 'preview_order');
      const p = payload(preview);
      assert.ok(p.total > 2000);
      assert.equal(p.requires_high_value_confirmation, true);

      const blocked = await callTool(s, 'place_order', { confirmation_id: p.confirmation_id });
      assert.equal(blocked.isError, true);
      assert.equal(payload(blocked).error.code, 'HIGH_VALUE_CONFIRMATION_REQUIRED');

      const placed = await callTool(s, 'place_order', {
        confirmation_id: p.confirmation_id,
        confirm_high_value: true,
      });
      assert.ok(!placed.isError, JSON.stringify(placed));
      assert.ok(payload(placed).total > 2000);
    } finally {
      await s.close();
    }
  });

  await test('preference memory: get_order_history returns the usual order and respects profile changes', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const s = await connect(token);
    try {
      const empty = payload(await callTool(s, 'get_order_history'));
      assert.equal(empty.has_history, false);
      assert.equal(empty.usual, null);

      // Place one order: 2 x Mysore Masala Dosa (D0001, veg, not Jain-friendly) from Chaat Hub 1.
      const dish = dishes.find((d) => d.id === 'D0001')!;
      assert.ok(dish && !dish.jain_friendly);
      const added = await callTool(s, 'add_to_cart', { dish_id: dish.id, qty: 2 });
      assert.ok(!added.isError);
      const p = payload(await callTool(s, 'preview_order'));
      const placed = await callTool(s, 'place_order', { confirmation_id: p.confirmation_id });
      assert.ok(!placed.isError, JSON.stringify(placed));

      const history = payload(await callTool(s, 'get_order_history', { restaurant: 'Chaat Hub' }));
      assert.equal(history.has_history, true);
      assert.ok(history.usual, 'usual order missing');
      assert.equal(history.usual.restaurant.id, 'R001');
      assert.equal(history.usual.items[0].dish_id, dish.id);
      assert.equal(history.usual.items[0].qty, 2);
      assert.equal(history.usual.times_ordered, 1);
      assert.equal(history.usual.can_reorder, true);
      assert.equal(history.favorite_restaurants[0].id, 'R001');
      assert.equal(history.orders.length, 1);

      // Another user sees no history and no usual order.
      const other = await connect(await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' }));
      try {
        const otherHistory = payload(await callTool(other, 'get_order_history'));
        assert.equal(otherHistory.has_history, false);
        assert.equal(otherHistory.usual, null);
      } finally {
        await other.close();
      }

      // After switching to a Jain diet, the saved usual is flagged as not reorderable.
      const patched = await fetch(`${base}/api/me`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ diet: 'jain' }),
      });
      assert.equal(patched.status, 200);
      const after = payload(await callTool(s, 'get_order_history'));
      assert.equal(after.usual.can_reorder, false);
      assert.match(after.usual.items[0].issue, /Jain/i);
      assert.match(after.usual.blocked_reason, /conflict/i);
    } finally {
      await s.close();
    }
  });

  await test('per-user isolation: carts and orders are separate', async () => {
    const a = await connect(await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' }));
    const b = await connect(await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' }));
    try {
      const dish = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg')!;
      await callTool(a, 'add_to_cart', { dish_id: dish.id });
      const cartB = payload(await callTool(b, 'view_cart'));
      assert.equal(cartB.items.length, 0);
      const cartA = payload(await callTool(a, 'view_cart'));
      assert.equal(cartA.items.length, 1);
    } finally {
      await a.close();
      await b.close();
    }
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
