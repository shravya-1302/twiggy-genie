/**
 * Built-in rule-based demo agent. Used only when no LLM API key is configured
 * (or GENIE_PROVIDER=mock). It drives the same MCP tools through a simple state machine,
 * so the Genie UI and eval script work offline. Set GEMINI_API_KEY or GROQ_API_KEY for the real LLM.
 */
import type { AgentMessage, PendingConfirmation, ProviderTurnResult, ToolCall } from './types.js';
import type { User } from '../types.js';
import { isAffirmative } from './affirmative.js';

const FOOD_WORDS = [
  'paneer', 'chicken', 'biryani', 'dosa', 'idli', 'curry', 'fried rice', 'noodles', 'thali', 'roll',
  'momos', 'sandwich', 'pasta', 'soup', 'salad', 'kebab', 'tikka', 'masala', 'upma', 'vada',
  'pav bhaji', 'gulab', 'brownie', 'ice cream', 'kulfi', 'lassi', 'prawn', 'egg', 'chaat', 'pizza', 'burger',
];

const CATEGORY_MAP: Record<string, string> = {
  dessert: 'Desserts',
  chinese: 'Chinese',
  'south indian': 'South Indian',
  'north indian': 'North Indian',
  seafood: 'Seafood',
  'street food': 'Street Food',
  healthy: 'Healthy',
};

const MEAL_WORDS = new Set(['lunch', 'dinner', 'breakfast', 'food', 'meal']);

const ALLERGEN_HINTS: Record<string, string> = {
  prawn: 'shellfish',
  shrimp: 'shellfish',
  shellfish: 'shellfish',
  egg: 'egg',
  paneer: 'dairy',
  cheese: 'dairy',
  milk: 'dairy',
  bread: 'gluten',
  noodles: 'gluten',
  pasta: 'gluten',
};

interface Parsed {
  qty?: number;
  maxPrice?: number;
  maxEta?: number;
  spicy: boolean;
  q?: string;
  words: string[];
  category?: string;
  restaurantQuery?: string;
  conflicts: string[];
  wantsClarify: boolean;
  isEdit: boolean;
  wantsTwo: boolean;
  wantsLessSpicy: boolean;
  wantsMoreSpicy: boolean;
  wantsRemove: boolean;
  wantsUsual: boolean;
}

function matchNum(text: string, re: RegExp): number | undefined {
  const m = re.exec(text);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function parseRequest(text: string, user: User): Parsed {
  const lower = text.toLowerCase();

  const maxPrice = matchNum(lower, /(?:under|below|less than|within|max(?:imum)?|budget(?: of)?|upto|up to)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})/i);
  const maxEta =
    matchNum(lower, /(?:arrives?\s+in|in|within|deliver(?:s|y|ed)?\s+in)\s*(\d{1,3})\s*(?:min|mins|minutes)\b/i) ??
    matchNum(lower, /\b(\d{1,3})\s*(?:min|mins|minutes)\b/i);
  const spicy = /\bspicy\b/.test(lower);

  let qty: number | undefined;
  const mQty =
    lower.match(/(?:order|get|add|want|send|bring)\s+(\d{1,2})\b/) ??
    lower.match(/\b(\d{1,2})\s+(?:x\s+)?(?:paneer|chicken|biryani|dosa|idli|curry|naan|roti|roll|burger|pizza|sandwich|momos|samosa|dish|plates?|bowls?)/);
  if (mQty) qty = Number(mQty[1]);
  if (/\bfor\s+(?:two|2)\b/.test(lower)) qty = qty ?? 2;

  let restaurantQuery: string | undefined;
  const restMatch = lower.match(/\bfrom\s+([a-z0-9][a-z0-9 &'-]*?)(?=\s+(?:whatever|under|that|which|and|please|with)\b|[,.]|$)/);
  if (restMatch) {
    const cleaned = restMatch[1].replace(/\b\d+\b/g, '').replace(/\s+/g, ' ').trim();
    if (cleaned) restaurantQuery = cleaned;
  }

  const hits: { w: string; i: number }[] = [];
  for (const w of FOOD_WORDS) {
    const m = new RegExp(`\\b${w}s?\\b`, 'i').exec(lower);
    if (m) hits.push({ w, i: m.index });
  }
  hits.sort((a, b) => a.i - b.i);
  const words = [...new Set(hits.map((h) => h.w))];

  let category: string | undefined;
  for (const key of Object.keys(CATEGORY_MAP)) {
    if (new RegExp(`\\b${key}\\b`, 'i').test(lower)) {
      category = CATEGORY_MAP[key];
      break;
    }
  }

  // Meal words like "lunch" only: search by profile instead of by text.
  const qWords = words.filter((w) => !MEAL_WORDS.has(w));
  const q = qWords.length ? qWords.slice(0, 2).join(' ') : undefined;

  const conflicts: string[] = [];
  for (const w of words) {
    const allergen = ALLERGEN_HINTS[w];
    if (allergen && user.allergens.includes(allergen) && !conflicts.includes(allergen)) conflicts.push(allergen);
  }

  const wantsClarify =
    /(?:something|anything)\s+nice|anything good|surprise me|not sure|whatever you (?:like|recommend)|you (?:choose|decide)/.test(lower) ||
    /^(?:hi|hello|hey|help)\b/.test(lower.trim());

  const isEdit = /\b(?:make it (?:two|2)|swap|replace|change|switch|instead|remove|delete|drop|less spicy|more spicy|one more|add one)\b/.test(lower);

  return {
    qty,
    maxPrice,
    maxEta,
    spicy,
    q,
    words,
    category,
    restaurantQuery,
    conflicts,
    wantsClarify,
    isEdit,
    wantsTwo: /\bmake it (?:two|2)\b/.test(lower),
    wantsLessSpicy: /\b(?:less spicy|milder|less hot)\b/.test(lower),
    wantsMoreSpicy: /\b(?:more spicy|spicier|hotter)\b/.test(lower),
    wantsRemove: /\b(?:remove|delete|drop)\b/.test(lower),
    wantsUsual:
      /\b(?:my usual|the usual|usual order|order again|reorder|my regular|my favou?rite|same as (?:last time|before|yesterday)|last order)\b/.test(lower),
  };
}

interface ObservedCall {
  name: string;
  args: any;
  ok: boolean;
  data: any;
  code?: string;
  message?: string;
}

function collectTail(tail: AgentMessage[]): ObservedCall[] {
  const out: ObservedCall[] = [];
  let last: ToolCall | null = null;
  for (const m of tail) {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      last = m.tool_calls[m.tool_calls.length - 1];
    } else if (m.role === 'tool') {
      let data: any = null;
      let code: string | undefined;
      let message: string | undefined;
      try {
        const parsed = JSON.parse(m.content);
        if (parsed && parsed.error) {
          code = parsed.error.code;
          message = parsed.error.message;
        } else {
          data = parsed;
        }
      } catch {
        message = m.content;
      }
      out.push({ name: m.name, args: last?.args ?? {}, ok: m.ok, data, code, message });
    }
  }
  return out;
}

/** Items of a usual order that can be added right now (on the menu and safe for the profile). */
function safeUsualItems(usual: any): any[] {
  return (usual?.items ?? []).filter((i: any) => i.available && !i.issue);
}

function pickTarget(items: any[], words: string[]): any | undefined {
  if (!items.length) return undefined;
  for (const w of words) {
    const hit = items.find((i) => String(i.name).toLowerCase().includes(w));
    if (hit) return hit;
  }
  return items[0];
}

function swapContext(calls: ObservedCall[], parsed: Parsed) {
  const view = calls.find((c) => c.name === 'view_cart' && c.ok);
  const search = calls.find((c) => c.name === 'search_dishes' && c.ok && c.args?.restaurant_id);
  const cart = view?.data;
  if (!cart) return null;
  const items: any[] = cart.items ?? [];
  const original = pickTarget(items, parsed.words);
  if (!original) return null;
  const dishes: any[] = search?.data?.dishes ?? [];
  const replacement = dishes.find((d) => d.id !== original.dish_id);
  return { cart, original, replacement };
}

function summarizeCart(cart: any): string {
  if (!cart || !cart.items?.length) return 'Your cart is empty right now. Tell me what you feel like eating and I will find something that fits your diet and allergies.';
  const lines = cart.items.map((i: any) => `• ${i.qty} × ${i.name} — ₹${i.line_total}`);
  return `Your cart from ${cart.restaurant?.name ?? 'Twiggy'}:\n${lines.join('\n')}\nTotal: ₹${cart.total} · ETA about ${cart.eta_minutes} min`;
}

function previewText(d: any): string {
  if (!d) return 'Here is your preview. Shall I place the order?';
  const items: any[] = d.items ?? [];
  const lines = items.map((i) => `• ${i.qty} × ${i.name} — ₹${i.line_total}`);
  const head = `Here's your order preview from ${d.restaurant?.name ?? 'Twiggy'}:`;
  const tail = d.requires_high_value_confirmation
    ? `Your total is ₹${d.total}, which is above ₹2,000. Do you confirm this order?`
    : 'Shall I place the order?';
  return `${head}\n${lines.join('\n')}\nTotal: ₹${d.total} · ETA about ${d.eta_minutes} min\n${tail}`;
}

function orderText(d: any, cancelled = false): string {
  if (!d) return cancelled ? 'Order cancelled.' : 'Order placed.';
  if (cancelled || d.status === 'CANCELLED') return `Your order ${d.id} from ${d.restaurant_name} is cancelled.`;
  return `Order placed! ${d.id} from ${d.restaurant_name}: ${d.items.map((i: any) => `${i.qty} × ${i.name}`).join(', ')}. Total ₹${d.total} · ETA about ${d.eta_minutes} min. Track it any time — I will update you as it moves.`;
}

export function mockTurn(opts: {
  messages: AgentMessage[];
  user: User;
  pending: PendingConfirmation | null;
  onToken: (text: string) => void;
}): ProviderTurnResult {
  const { messages, user, pending, onToken } = opts;

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return answerWith('How can I help you order today?', onToken);

  const text = (messages[lastUserIdx] as { content: string }).content;
  const lower = text.toLowerCase();
  const tail = messages.slice(lastUserIdx + 1);
  const calls = collectTail(tail);
  const parsed = parseRequest(text, user);

  const answer = (t: string) => answerWith(t, onToken);
  const call = (name: string, args: Record<string, unknown> = {}) => makeCall(name, args);

  const triedDishIds = new Set(calls.filter((c) => c.name === 'add_to_cart').map((c) => String(c.args?.dish_id)));
  const last = calls[calls.length - 1];
  const searchDishCall = [...calls].reverse().find((c) => c.name === 'search_dishes');
  const menuCall = [...calls].reverse().find((c) => c.name === 'get_menu');
  const cart = calls.find((c) => c.name === 'view_cart' && c.ok)?.data;
  const swapMode = !!cart && /(swap|replace|change|switch|instead|less spicy|more spicy)/i.test(lower);

  // ------------------------------------------------------------ first step of the turn
  if (!calls.length) {
    if (isAffirmative(text)) {
      if (pending) {
        return call('place_order', {
          confirmation_id: pending.confirmation_id,
          ...(pending.requires_high_value_confirmation ? { confirm_high_value: true } : {}),
        });
      }
      return answer("There is nothing waiting for confirmation right now. Tell me what you'd like to order and I'll find something safe for you.");
    }

    if (parsed.wantsUsual) {
      return call('get_order_history', parsed.restaurantQuery ? { restaurant: parsed.restaurantQuery } : {});
    }

    if (parsed.conflicts.length) {
      const allergen = parsed.conflicts[0];
      return answer(
        `I can't order ${parsed.q ?? 'that'} because it contains ${allergen}, which is on your allergy profile. Would you like me to find a safe alternative?`,
      );
    }

    if (parsed.isEdit) return call('view_cart');

    if (parsed.wantsClarify) {
      return answer("Sure! Do you want something spicy, something light, or a dessert within a budget?");
    }

    const hasCriteria = !!parsed.q || !!parsed.category || !!parsed.restaurantQuery || parsed.maxPrice !== undefined || parsed.maxEta !== undefined || parsed.spicy;
    if (!parsed.q && !parsed.category && !parsed.restaurantQuery) {
      const keywords = ['non veg', 'non-veg', 'nonveg', 'veg', 'starter', 'starters', 'appetizer', 'appetizers', 'snack', 'snacks', 'dessert', 'desserts', 'sweet', 'sweets', 'seafood']
        .filter((k) => new RegExp(`\\b${k}\\b`, 'i').test(lower));
      if (keywords.length) return call('search_dishes', { q: keywords.join(' '), limit: 10 });
    }
    const dietOnly = /\b(?:jain|vegetarian|veg|gluten free|eggless)\b/.test(lower);
    if (!hasCriteria && !dietOnly) {
      return answer('What are you in the mood for today? Tell me a cuisine or dish, a budget, or how fast you need it.');
    }

    if (parsed.restaurantQuery) {
      return call('search_restaurants', { query: parsed.restaurantQuery, limit: 3 });
    }
    if (parsed.category) {
      return call('search_restaurants', {
        cuisine: parsed.category,
        ...(parsed.maxPrice !== undefined ? { max_price: parsed.maxPrice } : {}),
        ...(parsed.maxEta !== undefined ? { max_eta: parsed.maxEta } : {}),
        limit: 3,
      });
    }
    return call('search_dishes', buildDishSearchArgs(parsed));
  }

  // ------------------------------------------------------------ last call failed
  if (last && !last.ok) {
    if (last.name === 'place_order') {
      if (last.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED') {
        return answer('Your total is above ₹2,000, so I need one more confirmation from you. Do you confirm this order?');
      }
      if (last.code === 'INVALID_CONFIRMATION' || last.code === 'CONFIRMATION_EXPIRED' || last.code === 'CONFIRMATION_STALE' || last.code === 'CONFIRMATION_USED') {
        return call('preview_order');
      }
      return answer(`I couldn't place the order: ${last.message ?? last.code ?? 'unknown error'}`);
    }
    if (last.name === 'add_to_cart') {
      const candidates: any[] = searchDishCall?.data?.dishes ?? menuCall?.data?.items ?? [];
      const next = candidates.find((d) => !triedDishIds.has(d.id));
      if (next) return call('add_to_cart', { dish_id: next.id, qty: parsed.qty ?? 1 });
      return answer(`I couldn't add that dish: ${last.message ?? last.code ?? 'not available'}`);
    }
    if (last.name === 'preview_order' || last.name === 'view_cart' || last.name === 'track_order' || last.name === 'cancel_order') {
      return answer(`I couldn't finish that step: ${last.message ?? last.code ?? 'unknown error'}`);
    }
    return answer(`That step did not go through: ${last.message ?? last.code ?? 'unknown error'}`);
  }

  // ------------------------------------------------------------ last call succeeded
  switch (last.name) {
    case 'search_restaurants': {
      const restaurants: any[] = last.data?.restaurants ?? [];
      if (!restaurants.length) {
        const what = parsed.restaurantQuery ?? parsed.category ?? 'option';
        return answer(`I couldn't find a ${what} that fits your diet and allergies in ${user.city}. Would you like me to suggest something else?`);
      }
      return call('get_menu', {
        restaurant_id: restaurants[0].id,
        ...(parsed.maxPrice !== undefined ? { max_price: parsed.maxPrice } : {}),
        ...(parsed.maxEta !== undefined ? { max_eta: parsed.maxEta } : {}),
      });
    }

    case 'get_menu': {
      const items: any[] = last.data?.items ?? [];
      if (!items.length) return answer('Nothing on that menu fits your diet and allergies right now. Want me to look at another restaurant?');
      let pick = items[0];
      for (const w of parsed.words) {
        const hit = items.find((i) => String(i.name).toLowerCase().includes(w));
        if (hit) {
          pick = hit;
          break;
        }
      }
      return call('add_to_cart', { dish_id: pick.id, qty: parsed.qty ?? 1 });
    }

    case 'search_dishes': {
      if (swapMode && last.args?.restaurant_id) {
        const ctx = swapContext(calls, parsed);
        if (ctx?.replacement) return call('remove_from_cart', { dish_id: ctx.original.dish_id });
        return answer(`I couldn't find a suitable replacement at ${cart?.restaurant?.name ?? 'that restaurant'}. Your cart is unchanged.`);
      }
      const dishes: any[] = last.data?.dishes ?? [];
      if (!dishes.length) {
        const what = parsed.q ?? 'matching';
        const lowEta = parsed.maxEta !== undefined ? ` within ${parsed.maxEta} minutes` : '';
        return answer(`I couldn't find a safe ${what} option under your constraints${lowEta}. Would you like me to loosen the budget or try another cuisine?`);
      }
      const pick = dishes.find((d) => !triedDishIds.has(d.id)) ?? dishes[0];
      return call('add_to_cart', { dish_id: pick.id, qty: parsed.qty ?? 1 });
    }

    case 'get_order_history': {
      if (!last.data?.has_history) {
        return answer("You haven't placed an order yet, so I don't have a usual for you. What would you like to order?");
      }
      const usual = last.data?.usual;
      if (!usual) {
        return answer(
          parsed.restaurantQuery
            ? `I couldn't find a past order from ${parsed.restaurantQuery}. What would you like to order?`
            : "I couldn't find a completed past order to use as your usual. What would you like to order?",
        );
      }
      const safe = safeUsualItems(usual);
      if (!safe.length) {
        const blocked = (usual.items ?? [])
          .map((i: any) => `${i.name}${i.issue ? ` (${i.issue})` : ''}`)
          .join(', ');
        return answer(`Your usual from ${usual.restaurant.name} is not available right now: ${blocked}. Would you like me to find something else?`);
      }
      const next = safe.find((i: any) => !triedDishIds.has(i.dish_id)) ?? safe[0];
      return call('add_to_cart', { dish_id: next.dish_id, qty: next.qty });
    }

    case 'add_to_cart': {
      const usual = calls.find((c) => c.name === 'get_order_history' && c.ok)?.data?.usual;
      const remaining = safeUsualItems(usual).find((i: any) => !triedDishIds.has(i.dish_id));
      if (remaining) return call('add_to_cart', { dish_id: remaining.dish_id, qty: remaining.qty });
      return call('preview_order');
    }

    case 'update_cart_item':
      return call('preview_order');

    case 'remove_from_cart': {
      if (swapMode) {
        const ctx = swapContext(calls, parsed);
        if (ctx?.replacement) return call('add_to_cart', { dish_id: ctx.replacement.id, qty: ctx.original.qty });
      }
      if (last.data?.items?.length) return call('preview_order');
      return answer('Your cart is now empty.');
    }

    case 'clear_cart':
      return answer('Your cart is cleared. What would you like to order instead?');

    case 'view_cart': {
      const items: any[] = cart?.items ?? [];
      if (parsed.wantsTwo) {
        if (!items.length) return answer('Your cart is empty. What would you like two of?');
        return call('update_cart_item', { dish_id: items[0].dish_id, qty: 2 });
      }
      if (swapMode) {
        if (!items.length) return answer('Your cart is empty. What would you like to change?');
        const target = pickTarget(items, parsed.words);
        if (!target) return answer('I could not find that item in your cart.');
        if (parsed.wantsLessSpicy && target.spice_level <= 1) {
          return answer(`${target.name} is already the mildest dish on the menu. Would you like me to swap it for something completely different?`);
        }
        const spiceFilter: Record<string, unknown> = parsed.wantsMoreSpicy
          ? { min_spice: Math.min(5, target.spice_level + 1) }
          : { max_spice: Math.max(1, target.spice_level - 1) };
        return call('search_dishes', { restaurant_id: cart.restaurant.id, ...spiceFilter, limit: 10 });
      }
      if (parsed.wantsRemove) {
        const target = pickTarget(items, parsed.words);
        if (!target) return answer('I could not find that item in your cart.');
        return call('remove_from_cart', { dish_id: target.dish_id });
      }
      return answer(summarizeCart(cart));
    }

    case 'preview_order': {
      const usual = calls.find((c) => c.name === 'get_order_history' && c.ok)?.data?.usual;
      const prefix =
        usual && last.data?.restaurant?.id === usual.restaurant.id ? `This is your usual from ${usual.restaurant.name}.\n` : '';
      return answer(prefix + previewText(last.data));
    }

    case 'place_order':
      return answer(orderText(last.data));

    case 'track_order': {
      const d = last.data;
      if (!d) return answer('I could not find that order.');
      return answer(`Order ${d.id} from ${d.restaurant_name} is ${d.status}.${d.minutes_remaining !== null && d.minutes_remaining !== undefined ? ` About ${d.minutes_remaining} min to go.` : ''} Total ₹${d.total}.`);
    }

    case 'cancel_order':
      return answer(orderText(last.data, true));

    default:
      return answer('Done. Anything else you would like to change?');
  }
}

function buildDishSearchArgs(parsed: Parsed): Record<string, unknown> {
  const args: Record<string, unknown> = { limit: 10 };
  if (parsed.q) args.q = parsed.q;
  if (parsed.maxPrice !== undefined) args.max_price = parsed.maxPrice;
  if (parsed.maxEta !== undefined) args.max_eta = parsed.maxEta;
  if (parsed.spicy) args.min_spice = 3;
  return args;
}

function answerWith(text: string, onToken: (t: string) => void): ProviderTurnResult {
  onToken(text);
  return { text, toolCalls: [] };
}

let mockCallSeq = 0;

function makeCall(name: string, args: Record<string, unknown>): ProviderTurnResult {
  mockCallSeq += 1;
  return { text: '', toolCalls: [{ id: `mcall_${mockCallSeq}_${Date.now().toString(36)}`, name, args }] };
}

