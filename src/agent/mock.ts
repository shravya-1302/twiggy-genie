/**
 * Built-in rule-based demo agent. Used only when no LLM API key is configured
 * (or GENIE_PROVIDER=mock). It drives the same MCP tools through a simple state machine,
 * so the Genie UI and eval script work offline. Set GEMINI_API_KEY or GROQ_API_KEY for the real LLM.
 */
import type { AgentMessage, PendingConfirmation, ProviderTurnResult, ToolCall } from './types.js';
import { HIGH_VALUE_LIMIT } from '../config.js';
import type { User } from '../types.js';
import { isAffirmative } from './affirmative.js';
import { replyLanguageFor, type ReplyLanguage } from './language.js';

const FOOD_WORDS = [
  'paneer', 'chicken', 'biryani', 'dosa', 'idli', 'curry', 'fried rice', 'noodles', 'thali', 'roll',
  'momos', 'sandwich', 'pasta', 'soup', 'salad', 'kebab', 'tikka', 'masala', 'upma', 'vada',
  'pav bhaji', 'gulab', 'brownie', 'ice cream', 'kulfi', 'lassi', 'prawn', 'egg', 'chaat', 'pizza', 'burger',
];

const highValueLabel = HIGH_VALUE_LIMIT.toLocaleString('en-IN');

const CATEGORY_MAP: Record<string, string> = {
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

  const maxPrice =
    matchNum(lower, /(?:under|below|less than|within|max(?:imum)?|budget(?: of)?|upto|up to)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})/i) ??
    // Hinglish: "300 se kam", "300 ke andar", "300 tak"
    matchNum(lower, /(?:₹|rs\.?|inr)?\s*(\d{2,5})\s*(?:rupees?|rupaye|rs)?\s*(?:se\s+kam|se\s+niche|ke\s+andar|ke\s+niche|tak)\b/i);
  const maxEta =
    matchNum(lower, /(?:arrives?\s+in|in|within|deliver(?:s|y|ed)?\s+in)\s*(\d{1,3})\s*(?:min|mins|minutes)\b/i) ??
    matchNum(lower, /\b(\d{1,3})\s*(?:min|mins|minutes)\b/i);
  const spicy = /\b(?:spicy|teekh\w*|tikha|tikhi|mirchi\w*|masaledar)\b/.test(lower);

  let qty: number | undefined;
  const mQty =
    lower.match(/(?:order|get|add|want|send|bring)\s+(\d{1,2})\b/) ??
    lower.match(/\b(\d{1,2})\s+(?:x\s+)?(?:paneer|chicken|biryani|dosa|idli|curry|naan|roti|roll|burger|pizza|sandwich|momos|samosa|dish|plates?|bowls?)/);
  if (mQty) qty = Number(mQty[1]);
  if (/\bfor\s+(?:two|2)\b/.test(lower)) qty = qty ?? 2;
  // Hinglish: "do ke liye", "2 logon ke liye", "3 ke liye"
  const keLiye = lower.match(/\b(do|2|\d{1,2})\s+(?:ke\s+liye|logon?\s+ke\s+liye|logo\s+ke\s+liye|bandon\s+ke\s+liye|janon?\s+ke\s+liye)\b/);
  if (keLiye) qty = qty ?? (keLiye[1] === 'do' ? 2 : Number(keLiye[1]));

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
    /\b(?:kuch\s+(?:ac+ha|achha|badhiya|bhi|special|khaas)|jo\s+aap|aap\s+(?:decide|choose|batao)|kya\s+(?:ac+ha|badhiya))\b/.test(lower) ||
    /^(?:hi|hello|hey|help|namaste|namaskar|kya\s+haal)\b/.test(lower.trim());

  const isEdit =
    /\b(?:make it (?:two|2)|swap|replace|change|switch|instead|remove|delete|drop|less spicy|more spicy|one more|add one)\b/.test(lower) ||
    /\b(?:badal\w*|badlo|hatao|hata\s+do|nikal\w*|nikaal\w*|ek\s+aur|kam\s+teekh\w*|zyada\s+teekh\w*|jada\s+teekh\w*)\b/.test(lower);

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
    wantsTwo: /\bmake it (?:two|2)\b|\b(?:do|2)\s+kar\s+do\b/.test(lower),
    wantsLessSpicy: /\b(?:less spicy|milder|less hot|kam\s+teekh\w*|kam\s+spicy|kam\s+mirchi)\b/.test(lower),
    wantsMoreSpicy: /\b(?:more spicy|spicier|hotter|zyada\s+teekh\w*|jada\s+teekh\w*|zyada\s+spicy|aur\s+teekh\w*)\b/.test(lower),
    wantsRemove: /\b(?:remove|delete|drop|hatao|hata\s+do|nikal\s+do|nikaal\s+do|mat\s+bhejo)\b/.test(lower),
    wantsUsual:
      /\b(?:my usual|the usual|usual order|order again|reorder|my regular|my favou?rite|same as (?:last time|before|yesterday)|last order|mera\s+usual|usual\s+wala|wahi\s+order|wohi\s+order|pichla\s+order|purana\s+order|phir\s+se\s+order)\b/.test(lower),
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

function summarizeCart(cart: any, lang: ReplyLanguage = 'en'): string {
  if (!cart || !cart.items?.length) {
    return lang === 'hinglish'
      ? 'Aapka cart abhi khali hai. Batao kya khana hai, main aapke diet aur allergy ke hisaab se dhundh dunga.'
      : 'Your cart is empty right now. Tell me what you feel like eating and I will find something that fits your diet and allergies.';
  }
  const lines = cart.items.map((i: any) => `• ${i.qty} × ${i.name} — ₹${i.line_total}`);
  if (lang === 'hinglish') {
    return `Aapka cart ${cart.restaurant?.name ?? 'Twiggy'} se:\n${lines.join('\n')}\nTotal: ₹${cart.total} · ETA lagbhag ${cart.eta_minutes} min`;
  }
  return `Your cart from ${cart.restaurant?.name ?? 'Twiggy'}:\n${lines.join('\n')}\nTotal: ₹${cart.total} · ETA about ${cart.eta_minutes} min`;
}

function previewText(d: any, lang: ReplyLanguage = 'en'): string {
  if (!d) {
    return lang === 'hinglish' ? 'Ye aapka order preview hai. Order place karun?' : 'Here is your preview. Shall I place the order?';
  }
  const items: any[] = d.items ?? [];
  const lines = items.map((i) => `• ${i.qty} × ${i.name} — ₹${i.line_total}`);
  if (lang === 'hinglish') {
    const head = `Aapka order preview ${d.restaurant?.name ?? 'Twiggy'} se:`;
    const tail = d.requires_high_value_confirmation
      ? `Aapka total ₹${d.total} hai, jo ₹${highValueLabel} se zyada hai. Order confirm karte hain?`
      : 'Order place karun?';
    return `${head}\n${lines.join('\n')}\nTotal: ₹${d.total} · ETA lagbhag ${d.eta_minutes} min\n${tail}`;
  }
  const head = `Here's your order preview from ${d.restaurant?.name ?? 'Twiggy'}:`;
  const tail = d.requires_high_value_confirmation
    ? `Your total is ₹${d.total}, which is above ₹${highValueLabel}. Do you confirm this order?`
    : 'Shall I place the order?';
  return `${head}\n${lines.join('\n')}\nTotal: ₹${d.total} · ETA about ${d.eta_minutes} min\n${tail}`;
}

function orderText(d: any, cancelled = false, lang: ReplyLanguage = 'en'): string {
  if (!d) {
    if (lang === 'hinglish') return cancelled ? 'Order cancel ho gaya.' : 'Order place ho gaya.';
    return cancelled ? 'Order cancelled.' : 'Order placed.';
  }
  if (cancelled || d.status === 'CANCELLED') {
    return lang === 'hinglish'
      ? `Aapka order ${d.id} (${d.restaurant_name}) cancel ho gaya.`
      : `Your order ${d.id} from ${d.restaurant_name} is cancelled.`;
  }
  const items = d.items.map((i: any) => `${i.qty} × ${i.name}`).join(', ');
  if (lang === 'hinglish') {
    return `Order place ho gaya! ${d.id} ${d.restaurant_name} se: ${items}. Total ₹${d.total} · ETA lagbhag ${d.eta_minutes} min. Kabhi bhi track kar sakte hain — main status batata rahunga.`;
  }
  return `Order placed! ${d.id} from ${d.restaurant_name}: ${items}. Total ₹${d.total} · ETA about ${d.eta_minutes} min. Track it any time — I will update you as it moves.`;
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
  const lang = replyLanguageFor(messages, lastUserIdx);
  const hinglish = lang === 'hinglish';
  // Reply in English or Hinglish, following the user's language.
  const say = (en: string, hi: string) => answer(hinglish ? hi : en);

  const triedDishIds = new Set(calls.filter((c) => c.name === 'add_to_cart').map((c) => String(c.args?.dish_id)));
  const last = calls[calls.length - 1];
  const searchDishCall = [...calls].reverse().find((c) => c.name === 'search_dishes');
  const dessertSearch = calls.find((c) => c.name === 'search_dishes' && /\b(desserts?|sweets?)\b/i.test(c.args.query));
  const snackFallback = dessertSearch && searchDishCall !== dessertSearch;
  const menuCall = [...calls].reverse().find((c) => c.name === 'get_menu');
  const cart = calls.find((c) => c.name === 'view_cart' && c.ok)?.data;
  const swapMode = !!cart && /(swap|replace|change|switch|instead|less spicy|more spicy|badal|badlo|hatao|hata|nikal|kam\s+teekh|zyada\s+teekh)/i.test(lower);

  // ------------------------------------------------------------ first step of the turn
  if (!calls.length) {
    if (isAffirmative(text)) {
      if (pending) {
        return call('place_order', {
          confirmation_id: pending.confirmation_id,
          ...(pending.requires_high_value_confirmation ? { confirm_high_value: true } : {}),
        });
      }
      return say(
        "There is nothing waiting for confirmation right now. Tell me what you'd like to order and I'll find something safe for you.",
        'Abhi koi order confirm karne ke liye nahi hai. Batao kya khana hai, main aapke diet aur allergy ke hisaab se safe option dhundh dunga.',
      );
    }

    if (parsed.wantsUsual) {
      return call('get_order_history', parsed.restaurantQuery ? { restaurant: parsed.restaurantQuery } : {});
    }

    if (parsed.conflicts.length) {
      const allergen = parsed.conflicts[0];
      return say(
        `I can't order ${parsed.q ?? 'that'} because it contains ${allergen}, which is on your allergy profile. Would you like me to find a safe alternative?`,
        `Main ${parsed.q ?? 'ye dish'} order nahi kar sakta kyunki usme ${allergen} hai, jo aapki allergy profile mein hai. Koi aur safe option dhundh lun?`,
      );
    }

    if (parsed.isEdit) return call('view_cart');

    if (parsed.wantsClarify) {
      return say(
        'Sure! Do you want something spicy, something light, or a dessert within a budget?',
        'Bilkul! Aapko kuch teekha chahiye, kuch halka, ya budget mein kuch meetha?',
      );
    }

    const hasCriteria = !!parsed.q || !!parsed.category || !!parsed.restaurantQuery || parsed.maxPrice !== undefined || parsed.maxEta !== undefined || parsed.spicy;
    if (!parsed.q && !parsed.category && !parsed.restaurantQuery) {
      const keywords = ['non veg', 'non-veg', 'nonveg', 'veg', 'starter', 'starters', 'appetizer', 'appetizers', 'snack', 'snacks', 'dessert', 'desserts', 'sweet', 'sweets', 'seafood']
        .filter((k) => new RegExp(`\\b${k}\\b`, 'i').test(lower));
      if (keywords.length) return call('search_dishes', buildDishSearchArgs(parsed, keywords.join(' ')));
    }
    const dietOnly = /\b(?:jain|vegetarian|veg|gluten free|eggless)\b/.test(lower);
    if (!hasCriteria && !dietOnly) {
      return say(
        'What are you in the mood for today? Tell me a cuisine or dish, a budget, or how fast you need it.',
        'Aaj kya khane ka mann hai? Koi dish ya cuisine batao, ya budget ya time batao.',
      );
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
        return say(
          `Your total is above ₹${highValueLabel}, so I need one more confirmation from you. Do you confirm this order?`,
          `Aapka total ₹${highValueLabel} se zyada hai, isliye ek baar aur confirmation chahiye. Order confirm karte hain?`,
        );
      }
      if (last.code === 'INVALID_CONFIRMATION' || last.code === 'CONFIRMATION_EXPIRED' || last.code === 'CONFIRMATION_STALE' || last.code === 'CONFIRMATION_USED') {
        return call('preview_order');
      }
      return say(
        `I couldn't place the order: ${last.message ?? last.code ?? 'unknown error'}`,
        `Order place nahi ho paya: ${last.message ?? last.code ?? 'unknown error'}`,
      );
    }
    if (last.name === 'add_to_cart') {
      const candidates: any[] = searchDishCall?.data?.dishes ?? menuCall?.data?.items ?? [];
      const next = candidates.find((d) => !triedDishIds.has(d.id));
      if (next) return call('add_to_cart', { dish_id: next.id, qty: parsed.qty ?? 1 });
      return say(
        `I couldn't add that dish: ${last.message ?? last.code ?? 'not available'}`,
        `Woh dish add nahi ho payi: ${last.message ?? last.code ?? 'available nahi hai'}`,
      );
    }
    if (last.name === 'preview_order' || last.name === 'view_cart' || last.name === 'track_order' || last.name === 'cancel_order') {
      return say(
        `I couldn't finish that step: ${last.message ?? last.code ?? 'unknown error'}`,
        `Yeh step pura nahi ho paya: ${last.message ?? last.code ?? 'unknown error'}`,
      );
    }
    return say(
      `That step did not go through: ${last.message ?? last.code ?? 'unknown error'}`,
      `Woh step nahi chala: ${last.message ?? last.code ?? 'unknown error'}`,
    );
  }

  // ------------------------------------------------------------ last call succeeded
  switch (last.name) {
    case 'search_restaurants': {
      const restaurants: any[] = last.data?.restaurants ?? [];
      if (!restaurants.length) {
        const what = parsed.restaurantQuery ?? parsed.category ?? 'option';
        return say(
          `I couldn't find a match for ${what} in ${user.city} that fits your diet, allergies and other limits. Would you like me to suggest something else?`,
          `Aapke diet aur allergy ke hisaab se ${what} ${user.city} mein nahi mila. Kuch aur suggest karun?`,
        );
      }
      return call('get_menu', {
        restaurant_id: restaurants[0].id,
        ...(parsed.maxPrice !== undefined ? { max_price: parsed.maxPrice } : {}),
        ...(parsed.maxEta !== undefined ? { max_eta: parsed.maxEta } : {}),
      });
    }

    case 'get_menu': {
      const items: any[] = last.data?.items ?? [];
      if (!items.length) {
        return say(
          'Nothing on that menu fits your diet and allergies right now. Want me to look at another restaurant?',
          'Us menu mein kuch bhi aapke diet aur allergy ke hisaab se nahi hai. Dusra restaurant dekhun?',
        );
      }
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
        return say(
          `I couldn't find a suitable replacement at ${cart?.restaurant?.name ?? 'that restaurant'}. Your cart is unchanged.`,
          `Us restaurant mein koi accha replacement nahi mila. Aapka cart waisa hi hai.`,
        );
      }
      const dishes: any[] = last.data?.dishes ?? [];
      // Search one other category at most, keeping the profile, ETA and budget.
      if (dessertSearch && (!dishes.length || last.data.applied?.match === 'similar')) {
        if (last === dessertSearch) {
          const query = last.args.query.replace(/\b(desserts?|sweets?)\b/g, 'snacks');
          return call('search_dishes', { ...last.args, query });
        }
        const budget = parsed.maxPrice === undefined ? '' : ` (₹${parsed.maxPrice})`;
        return say(
          `I couldn't find a dessert or snack in ${user.city} within your limits${budget}. Would you like to try another budget or category?`,
          `${user.city} mein aapki limits${budget} mein dessert ya snack nahi mila. Budget ya category badlein?`,
        );
      }
      if (!dishes.length) {
        const what = parsed.q ?? 'matching';
        const lowEta = parsed.maxEta !== undefined ? ` within ${parsed.maxEta} minutes` : '';
        return say(
          `I couldn't find a safe ${what} option under your constraints${lowEta}. Would you like me to loosen the budget or try another cuisine?`,
          `Aapke budget aur conditions mein koi safe ${what} option nahi mila. Budget thoda badhaun ya dusri cuisine try karun?`,
        );
      }
      if (snackFallback) return call('view_cart');
      const pick = dishes.find((d) => !triedDishIds.has(d.id)) ?? dishes[0];
      return call('add_to_cart', { dish_id: pick.id, qty: parsed.qty ?? 1 });
    }

    case 'get_order_history': {
      if (!last.data?.has_history) {
        return say(
          "You haven't placed an order yet, so I don't have a usual for you. What would you like to order?",
          'Aapne abhi tak koi order nahi kiya, isliye koi usual order nahi hai. Kya order karna hai?',
        );
      }
      const usual = last.data?.usual;
      if (!usual) {
        return say(
          parsed.restaurantQuery
            ? `I couldn't find a past order from ${parsed.restaurantQuery}. What would you like to order?`
            : "I couldn't find a completed past order to use as your usual. What would you like to order?",
          parsed.restaurantQuery
            ? `Aapka ${parsed.restaurantQuery} se koi purana order nahi mila. Kya order karna hai?`
            : 'Koi pura purana order nahi mila. Kya order karna hai?',
        );
      }
      const safe = safeUsualItems(usual);
      if (!safe.length) {
        const blocked = (usual.items ?? [])
          .map((i: any) => `${i.name}${i.issue ? ` (${i.issue})` : ''}`)
          .join(', ');
        return say(
          `Your usual from ${usual.restaurant.name} is not available right now: ${blocked}. Would you like me to find something else?`,
          `Aapka ${usual.restaurant.name} wala usual abhi available nahi hai: ${blocked}. Kuch aur dhundh lun?`,
        );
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
      return say('Your cart is now empty.', 'Aapka cart ab khali hai.');
    }

    case 'clear_cart':
      return say('Your cart is cleared. What would you like to order instead?', 'Cart clear ho gaya. Ab kya order karna hai?');

    case 'view_cart': {
      const items: any[] = cart?.items ?? [];
      if (snackFallback) {
        if (items.length) return say(
          'No matching dessert. Your cart is unchanged. Would you like to see snack alternatives?',
          'Dessert nahi mila. Cart mein koi badlav nahi kiya. Snacks dikhaun?',
        );
        return call('add_to_cart', { dish_id: searchDishCall?.data.dishes[0].id, qty: parsed.qty ?? 1 });
      }
      if (parsed.wantsTwo) {
        if (!items.length) return say('Your cart is empty. What would you like two of?', 'Cart khali hai. Kya order karna hai?');
        return call('update_cart_item', { dish_id: items[0].dish_id, qty: 2 });
      }
      if (swapMode) {
        if (!items.length) return say('Your cart is empty. What would you like to change?', 'Cart khali hai. Kya badalna hai?');
        const target = pickTarget(items, parsed.words);
        if (!target) return say('I could not find that item in your cart.', 'Woh item aapke cart mein nahi mila.');
        if (parsed.wantsLessSpicy && target.spice_level <= 1) {
          return say(
            `${target.name} is already the mildest dish on the menu. Would you like me to swap it for something completely different?`,
            `${target.name} already sabse kam teekha dish hai. Koi bilkul alag dish swap karun?`,
          );
        }
        const spiceFilter: Record<string, unknown> = parsed.wantsMoreSpicy
          ? { min_spice: Math.min(5, target.spice_level + 1) }
          : { max_spice: Math.max(1, target.spice_level - 1) };
        return call('search_dishes', { restaurant_id: cart.restaurant.id, ...spiceFilter, limit: 10 });
      }
      if (parsed.wantsRemove) {
        const target = pickTarget(items, parsed.words);
        if (!target) return say('I could not find that item in your cart.', 'Woh item aapke cart mein nahi mila.');
        return call('remove_from_cart', { dish_id: target.dish_id });
      }
      return answer(summarizeCart(cart, lang));
    }

    case 'preview_order': {
      const usual = calls.find((c) => c.name === 'get_order_history' && c.ok)?.data?.usual;
      const prefix =
        usual && last.data?.restaurant?.id === usual.restaurant.id
          ? hinglish
            ? `Ye aapka ${usual.restaurant.name} wala usual order hai.\n`
            : `This is your usual from ${usual.restaurant.name}.\n`
          : '';
      if (snackFallback || searchDishCall?.data?.applied?.match === 'similar') {
        const requested = (dessertSearch ?? searchDishCall)?.args.query;
        return answer((hinglish
          ? `${requested} ka exact match nahi mila. Ye ek alternative hai.\n`
          : `No exact match for ${requested} within your limits. Here's an alternative.\n`) + previewText(last.data, lang));
      }
      return answer(prefix + previewText(last.data, lang));
    }

    case 'place_order':
      return answer(orderText(last.data, false, lang));

    case 'track_order': {
      const d = last.data;
      if (!d) return say('I could not find that order.', 'Woh order nahi mila.');
      if (hinglish) {
        const left = d.minutes_remaining !== null && d.minutes_remaining !== undefined ? ` ${d.minutes_remaining} min baaki hain.` : '';
        return answer(`Order ${d.id} ${d.restaurant_name} se ab ${d.status} hai.${left} Total ₹${d.total}.`);
      }
      return answer(`Order ${d.id} from ${d.restaurant_name} is ${d.status}.${d.minutes_remaining !== null && d.minutes_remaining !== undefined ? ` About ${d.minutes_remaining} min to go.` : ''} Total ₹${d.total}.`);
    }

    case 'cancel_order':
      return answer(orderText(last.data, true, lang));

    default:
      return say('Done. Anything else you would like to change?', 'Ho gaya. Kuch aur badalna hai?');
  }
}

function buildDishSearchArgs(parsed: Parsed, query = parsed.q): Record<string, unknown> {
  const args: Record<string, unknown> = { limit: 10 };
  if (query) args.query = query;
  if (parsed.maxPrice !== undefined) args.max_price = parsed.maxPrice / Math.max(1, parsed.qty ?? 1);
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

