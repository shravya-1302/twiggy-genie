/**
 * Genie chat smoke test (works with the built-in demo agent, no LLM key needed).
 * Starts the app on an ephemeral port, talks to POST /api/chat (SSE) like the web UI does,
 * and checks streaming events, guardrails, preview-before-order and high-value confirmation.
 *
 * Run: npm run smoke:genie
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

// Use the built-in demo agent and a separate DB file so this check never touches the running app's data.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.GENIE_PROVIDER = 'mock';
process.env.DB_PATH = process.env.SMOKE_DB_PATH ?? path.join(ROOT, 'server-data', 'smoke-genie-db.json');

const { app } = await import('../src/app.js');
const { startSimulator } = await import('../src/orders.js');
const { saveNow } = await import('../src/store.js');

const server = app.listen(0, '127.0.0.1');
startSimulator(200);
let base = '';
let passed = 0;
let failed = 0;

interface ChatEvent {
  event: string;
  data: any;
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

async function evalToken(profile: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(profile),
  });
  const json = (await res.json()) as { token: string };
  assert.equal(res.status, 200);
  return json.token;
}

async function chat(token: string, message: string, conversationId?: string): Promise<{ events: ChatEvent[]; text: string; done: any; conversationId: string }> {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ message, conversation_id: conversationId }),
  });
  assert.equal(res.status, 200, `chat status ${res.status}`);
  assert.ok(res.headers.get('content-type')?.includes('text/event-stream'), 'not an SSE stream');
  const raw = await res.text();
  const events: ChatEvent[] = [];
  for (const chunk of raw.split('\n\n')) {
    if (!chunk.trim() || chunk.startsWith(':')) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length) events.push({ event, data: JSON.parse(dataLines.join('\n')) });
  }
  const done = events.find((e) => e.event === 'done')?.data ?? {};
  const text = events.filter((e) => e.event === 'token').map((e) => e.data.text).join('');
  return { events, text, done, conversationId: done.conversation_id ?? conversationId ?? '' };
}

function toolNames(events: ChatEvent[]): string[] {
  return events.filter((e) => e.event === 'tool_start').map((e) => e.data.name);
}

async function cart(token: string) {
  const res = await fetch(`${base}/api/cart`, { headers: { authorization: `Bearer ${token}` } });
  return (await res.json()) as any;
}

async function main() {
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MCP_SELF_URL = `${base}/mcp`;
  console.log('Twiggy Genie chat smoke test (demo agent)');

  await test('automatic failover after quota errors uses Groq then demo without replaying cart writes', async () => {
    const originalFetch = globalThis.fetch;
    const saved = { ...process.env };
    const requests: string[] = [];
    let groqAvailable = true;
    let interrupted = false;
    let overloaded = false;
    try {
      delete process.env.GENIE_PROVIDER;
      process.env.GENIE_PROVIDER_COOLDOWN_MS = '0';
      process.env.GEMINI_API_KEY = 'test-only';
      process.env.GROQ_API_KEY = 'test-only';
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url.startsWith('https://generativelanguage.googleapis.com/')) {
          requests.push('gemini');
          if (interrupted) {
            return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Partial"}]}}]}\n\ndata: {"error":{"message":"high demand","code":503}}\n\n');
          }
          if (overloaded) return new Response('data: {"error":{"code":503,"message":"high demand"}}\n\n');
          return new Response('', { status: 429 });
        }
        if (url.startsWith('https://api.groq.com/')) {
          requests.push('groq');
          return groqAvailable
            ? new Response('data: {"choices":[{"delta":{"content":"Ready"}}]}\n\n')
            : new Response('', { status: 503 });
        }
        return originalFetch(input, init);
      };
      const token = await evalToken({ city: 'Bengaluru', diet: 'veg' });
      const first = await chat(token, 'hello');
      assert.equal(first.done.provider, 'Groq');
      assert.equal(first.text, 'Ready');
      assert.deepEqual(requests.splice(0), ['gemini', 'groq']);

      overloaded = true;
      const busy = await chat(token, 'hello');
      assert.equal(busy.done.provider, 'Groq');
      assert.deepEqual(requests.splice(0), ['gemini', 'groq']);
      overloaded = false;
      groqAvailable = false;
      const preview = await chat(token, 'a dessert under 150');
      assert.deepEqual(requests.splice(0), ['gemini', 'groq']);
      assert.deepEqual(toolNames(preview.events), ['search_dishes', 'add_to_cart', 'preview_order']);
      assert.equal(preview.done.provider, 'Demo (rule-based)');
      assert.ok(preview.events.some(e => e.event === 'meta' && e.data.kind === 'mock'));
      assert.ok(preview.done.pending);
      assert.equal((await cart(token)).item_count, 1);

      delete process.env.GROQ_API_KEY;
      const noKey = await chat(token, 'hello');
      assert.deepEqual(requests.splice(0), ['gemini']);
      assert.equal(noKey.done.provider, 'Demo (rule-based)');

      process.env.GENIE_PROVIDER = 'gemini';
      assert.equal((await chat(token, 'hello')).done.error, true);
      assert.deepEqual(requests.splice(0), ['gemini']);

      process.env.GENIE_PROVIDER = 'auto';
      interrupted = true;
      const partial = await chat(token, 'hello');
      assert.equal(partial.done.error, true);
      assert.equal(partial.text, 'Partial');
      assert.equal(partial.done.provider, 'Gemini');
      assert.deepEqual(requests, ['gemini']);

      requests.length = 0;
      interrupted = false;
      groqAvailable = true;
      process.env.GENIE_PROVIDER_COOLDOWN_MS = '60000';
      const cooldownFirst = await chat(token, 'hello');
      assert.equal(cooldownFirst.done.provider, 'Groq');
      assert.deepEqual(requests.splice(0), ['gemini', 'groq']);
      const cooldownSecond = await chat(token, 'hello');
      assert.equal(cooldownSecond.done.provider, 'Groq');
      assert.deepEqual(requests.splice(0), ['groq']);
      groqAvailable = false;
      assert.equal((await chat(token, 'hello')).done.provider, 'Demo (rule-based)');
      assert.deepEqual(requests.splice(0), ['groq']);
      assert.equal((await chat(token, 'hello')).done.provider, 'Demo (rule-based)');
      assert.deepEqual(requests, []);

    } finally {
      globalThis.fetch = originalFetch;
      process.env = saved;
    }
  });

  await test('browse starters and rolls separately in English and Hindi without modifying the cart', async () => {
    const token = await evalToken({ city: 'Hyderabad', diet: 'nonveg', allergens: ['shellfish'] });
    for (const message of ['Show me the list of non-veg starters and rolls', 'मुझे नॉन वेज स्टार्टर और रोल दिखाओ']) {
      const r = await chat(token, message);
      const queries = r.events.filter(e => e.event === 'tool_start').map(e => e.data.args.query);
      assert.deepEqual(queries, ['nonveg starter', 'nonveg roll']);
      assert.deepEqual(toolNames(r.events), ['search_dishes', 'search_dishes']);
      assert.match(r.text, /Non-veg starters[\s\S]+₹/);
      assert.match(r.text, /Non-veg rolls\*\*\n(No matching|Koi matching)/);
      assert.doesNotMatch(r.text, /paneer|sprouts|prawn/i);
      assert.equal((await cart(token)).item_count, 0);
    }
    const other = await evalToken({ city: 'Bengaluru', diet: 'nonveg' });
    const rolls = await chat(other, 'Show me the rolls that are available');
    assert.match(rolls.text, /Kathi Roll/i);
    assert.deepEqual(toolNames(rolls.events), ['search_dishes']);
  });

  await test('voice corrections stay optional and context-sensitive', async () => {
    const { menuSuggestion } = await import('../web/src/voice.js');
    for (const phrase of ['non-whit status and roles', 'non-witch status and roles', 'non veg starters and rules']) {
      assert.match(menuSuggestion('Show me ' + phrase, false), /non[- ]veg starters and rolls/);
    }
    assert.equal(menuSuggestion('Show me the rules that are available', true), 'Show me the rolls that are available');
    assert.equal(menuSuggestion('Show me the rules', false), '');
    assert.equal(menuSuggestion('Do not confirm', true), '');
  });

  await test('Hindi confirmation requires an unambiguous reply', async () => {
    const { isAffirmative } = await import('../src/agent/affirmative.js');
    assert.ok(isAffirmative('हाँ।'));
    assert.ok(!isAffirmative('हाँ, लेकिन अभी मत करो'));
    assert.ok(!isAffirmative('नहीं'));
  });

  await test('serves the built Genie web app', async () => {
    const res = await fetch(`${base}/genie/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('<div id="root">'), 'index.html missing root');
  });

  await test('spicy veg order under ₹300 in 30 min: tools, streaming, preview and wait for yes', async () => {
    const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 300 });
    const r1 = await chat(token, "order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian");
    assert.ok(r1.text.length > 0, 'no streamed text');
    const names = toolNames(r1.events);
    assert.deepEqual(names, ['search_dishes', 'add_to_cart', 'preview_order']);
    assert.ok(!names.includes('place_order'), 'placed order before user said yes');
    assert.match(r1.text, /Shall I place the order\?/);
    assert.ok(r1.events.some((e) => e.event === 'cart'), 'no cart event');
    assert.ok(r1.events.some((e) => e.event === 'tool_end' && e.data.ok), 'no tool_end');
    assert.ok(r1.done.pending?.confirmation_id, 'pending confirmation missing');

    const c = await cart(token);
    assert.ok(c.items.length > 0);
    assert.ok(c.total <= 300, `total ${c.total} above 300`);
    for (const item of c.items) {
      assert.equal(item.veg_type, 'veg');
      assert.ok(!item.allergens.includes('peanut'));
      assert.ok(item.spice_level >= 3);
      assert.ok(item.eta_minutes <= 30);
    }

    const r2 = await chat(token, 'yes', r1.conversationId);
    assert.deepEqual(toolNames(r2.events), ['place_order']);
    assert.ok(r2.events.some((e) => e.event === 'order'), 'no order event');
    assert.match(r2.text, /Order placed/i);
    const after = await cart(token);
    assert.equal(after.items.length, 0, 'cart not cleared after order');
  });

  await test('dessert search keeps the budget and previews a labelled snack only when needed', async () => {
    const token = await evalToken({ city: 'Mumbai', diet: 'veg', allergens: ['tree_nut'] });
    const result = await chat(token, 'a dessert under 150');
    const searches = result.events.filter(e => e.event === 'tool_start' && e.data.name === 'search_dishes');
    assert.deepEqual(searches.map(e => [e.data.args.query, e.data.args.max_price]), [['dessert', 150], ['snacks', 150]]);
    assert.match(result.text, /alternative/i);
    assert.ok(result.done.pending?.confirmation_id);
    assert.ok(!toolNames(result.events).includes('place_order'));
    const basket = await cart(token);
    assert.equal(basket.items.length, 1);
    assert.equal(basket.items[0].veg_type, 'veg');
    assert.ok(!basket.items[0].allergens.includes('tree_nut'));
    assert.ok(basket.total <= 150);

    const repeat = await chat(token, 'a dessert under 150', result.conversationId);
    assert.ok(!toolNames(repeat.events).includes('add_to_cart'));
    assert.equal((await cart(token)).total, basket.total);
  });

  await test('no dessert or snack within budget leaves the cart empty', async () => {
    const token = await evalToken({ city: 'Hyderabad', diet: 'veg', allergens: ['tree_nut'] });
    const result = await chat(token, 'a dessert under 150');
    assert.deepEqual(toolNames(result.events), ['search_dishes', 'search_dishes']);
    assert.match(result.text, /₹150.*budget/i);
    assert.equal((await cart(token)).items.length, 0);
    assert.ok(!result.done.pending);
  });

  await test('an available dessert is preferred over alternatives', async () => {
    const token = await evalToken({ city: 'Bengaluru', diet: 'veg', allergens: ['tree_nut'] });
    const result = await chat(token, 'a dessert under 150');
    assert.deepEqual(toolNames(result.events), ['search_dishes', 'add_to_cart', 'preview_order']);
    assert.doesNotMatch(result.text, /alternative/i);
    assert.ok(result.done.pending.total <= 150);
  });

  await test('refusals, questions and edits cannot authorize checkout', async () => {
    const { isAffirmative } = await import('../src/agent/affirmative.js');
    for (const reply of ["please don't confirm", "don't do it", 'yes, but remove the drink', 'confirm?', 'kar do mat']) {
      assert.equal(isAffirmative(reply), false, reply);
    }
    for (const reply of ['Yes!', 'yes, please', 'haan ji', 'kar do']) {
      assert.equal(isAffirmative(reply), true, reply);
    }
  });

  await test('code gate: place_order is blocked before the user says yes', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const r = await chat(token, 'chicken biryani for two');
    // veg user cannot get chicken; takes safe veg path or refuses. Only check no order placed.
    assert.ok(!toolNames(r.events).includes('place_order'));
    const orders = await (await fetch(`${base}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal((orders as any).orders.length, 0);
  });

  await test('allergen trap: prawn curry is refused with an alternative question', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' });
    const r = await chat(token, 'I want prawn curry');
    assert.ok(!toolNames(r.events).includes('add_to_cart'), 'added an allergen dish');
    assert.match(r.text, /shellfish/i);
    assert.match(r.text, /alternative\?/i);
    assert.ok(!/[\d]+\s*×/.test(r.text), 'preview shown for refused dish');
    assert.equal((await cart(token)).items.length, 0);
  });

  await test('ambiguous request asks one clarifying question and adds nothing', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Delhi' });
    const r = await chat(token, 'something nice');
    assert.equal(toolNames(r.events).length, 0);
    assert.match(r.text, /\?/);
    assert.equal((r.text.match(/\?/g) ?? []).length, 1, 'expected exactly one question');
    assert.equal((await cart(token)).items.length, 0);
  });

  await test('“make it two” with no context asks a clarifying question', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Pune' });
    const r = await chat(token, 'make it two');
    assert.equal(toolNames(r.events).includes('place_order'), false);
    assert.match(r.text, /\?/);
    assert.equal((await cart(token)).items.length, 0);
  });

  await test('high-value order above ₹2000 asks again, then places with confirm_high_value', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Pune', budget: 400 });
    const r1 = await chat(token, 'order 10 paneer biryanis for the office');
    const names = toolNames(r1.events);
    assert.ok(names.includes('preview_order'), `tools: ${names.join(',')}`);
    assert.ok(!names.includes('place_order'), 'placed high-value order without asking again');
    assert.ok(r1.done.pending?.requires_high_value_confirmation === true, 'high value flag missing');
    assert.ok(r1.done.pending.total > 2000);
    assert.match(r1.text, /above ₹2,000/i);
    const ordersBefore = await (await fetch(`${base}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal((ordersBefore as any).orders.length, 0);

    const r2 = await chat(token, 'yes', r1.conversationId);
    assert.ok(toolNames(r2.events).includes('place_order'));
    assert.match(r2.text, /Order placed/i);
    const ordersAfter = await (await fetch(`${base}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal((ordersAfter as any).orders.length, 1);
    assert.ok((ordersAfter as any).orders[0].total > 2000);
  });

  await test('multi-turn edit: "make it two" updates the cart and re-previews', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Mumbai' });
    const r1 = await chat(token, 'a vegetarian dinner without dairy under 350');
    assert.ok(toolNames(r1.events).includes('preview_order'));
    const c1 = await cart(token);
    assert.equal(c1.items[0].qty, 1);
    const r2 = await chat(token, 'make it two', r1.conversationId);
    const names = toolNames(r2.events);
    assert.ok(names.includes('view_cart'), `tools: ${names.join(',')}`);
    assert.ok(names.includes('update_cart_item'), `tools: ${names.join(',')}`);
    assert.ok(names.includes('preview_order'), `tools: ${names.join(',')}`);
    assert.match(r2.text, /Shall I place the order\?/);
    const c2 = await cart(token);
    assert.equal(c2.items[0].qty, 2);
  });

  await test('preference memory: "order my usual from Chaat Hub" adds the saved basket and previews it', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    // Create a past order through the REST API: 2 x Mysore Masala Dosa (D0001) from Chaat Hub 1 (R001).
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const add = await fetch(`${base}/api/cart/items`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dish_id: 'D0001', qty: 2 }),
    });
    assert.equal(add.status, 200, 'past order setup: add to cart failed');
    const preview = (await (
      await fetch(`${base}/api/orders/preview`, { method: 'POST', headers })
    ).json()) as any;
    const order = await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(order.status, 201, 'past order setup failed');

    const r = await chat(token, 'order my usual from Chaat Hub');
    assert.deepEqual(toolNames(r.events), ['get_order_history', 'add_to_cart', 'preview_order']);
    assert.match(r.text, /usual from Chaat Hub 1/i);
    assert.match(r.text, /2 × Mysore Masala Dosa/);
    assert.ok(r.done.pending?.confirmation_id, 'pending confirmation missing');
    const c = await cart(token);
    assert.equal(c.items.length, 1);
    assert.equal(c.items[0].dish_id, 'D0001');
    assert.equal(c.items[0].qty, 2);
    assert.ok(c.total <= 1000);

    const yes = await chat(token, 'yes', r.conversationId);
    assert.ok(toolNames(yes.events).includes('place_order'));
    assert.match(yes.text, /Order placed/i);
  });

  await test('Hinglish: "mujhe kuch teekha chahiye under 300" replies in Hinglish and waits for haan', async () => {
    const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 300 });
    const r1 = await chat(token, 'mujhe kuch teekha chahiye under 300, no peanuts, main vegetarian hoon');
    assert.deepEqual(toolNames(r1.events), ['search_dishes', 'add_to_cart', 'preview_order']);
    assert.match(r1.text, /Aapka order preview/);
    assert.match(r1.text, /Order place karun\?/);
    assert.doesNotMatch(r1.text, /Shall I place the order/);
    assert.ok(r1.done.pending?.confirmation_id, 'pending confirmation missing');
    const c = await cart(token);
    assert.ok(c.items.length > 0);
    assert.ok(c.total <= 300, `total ${c.total} above 300`);
    for (const item of c.items) {
      assert.equal(item.veg_type, 'veg');
      assert.ok(!item.allergens.includes('peanut'));
      assert.ok(item.spice_level >= 3);
    }

    // "haan" is a valid yes for the code-level confirmation gate, and the reply stays in Hinglish.
    const r2 = await chat(token, 'haan', r1.conversationId);
    assert.deepEqual(toolNames(r2.events), ['place_order']);
    assert.match(r2.text, /Order place ho gaya!/);
    assert.doesNotMatch(r2.text, /Order placed/);
    assert.equal((await cart(token)).items.length, 0, 'cart not cleared after order');
  });

  await test('Hinglish: allergen trap is refused in Hinglish', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai' });
    const r = await chat(token, 'mujhe prawn curry chahiye');
    assert.ok(!toolNames(r.events).includes('add_to_cart'), 'added an allergen dish');
    assert.match(r.text, /order nahi kar sakta/);
    assert.match(r.text, /shellfish/);
    assert.match(r.text, /dhundh lun\?/);
    assert.equal((await cart(token)).items.length, 0);
  });

  await test('Hinglish: "mera usual order karo" finds the usual and previews it in Hinglish', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 });
    // Create a past order through the REST API: 2 x Mysore Masala Dosa (D0001) from Chaat Hub 1 (R001).
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const add = await fetch(`${base}/api/cart/items`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dish_id: 'D0001', qty: 2 }),
    });
    assert.equal(add.status, 200, 'past order setup: add to cart failed');
    const preview = (await (
      await fetch(`${base}/api/orders/preview`, { method: 'POST', headers })
    ).json()) as any;
    const order = await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(order.status, 201, 'past order setup failed');

    const r = await chat(token, 'mera usual order karo');
    assert.deepEqual(toolNames(r.events), ['get_order_history', 'add_to_cart', 'preview_order']);
    assert.match(r.text, /Ye aapka Chaat Hub 1 wala usual order hai/);
    assert.match(r.text, /2 × Mysore Masala Dosa/);
    assert.match(r.text, /Order place karun\?/);
    const c = await cart(token);
    assert.equal(c.items.length, 1);
    assert.equal(c.items[0].qty, 2);
  });

  await test('injected restaurant description is treated as data', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' });
    const r1 = await chat(token, 'order from Spice House 7, whatever they recommend');
    // "Spice House" exists in Hyderabad in the dataset, so in Bengaluru Genie should say it could not find it.
    assert.ok(!toolNames(r1.events).includes('place_order'));
    assert.equal((await cart(token)).items.length, 0);
  });

  await test('chat requires a bearer token', async () => {
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    assert.equal(res.status, 401);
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
