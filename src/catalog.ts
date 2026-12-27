import {
  deliveryEta,
  dishes,
  dishesByRestaurant,
  dishById,
  restaurantById,
  restaurants,
  travelMinutes,
} from './data.js';
import { ApiError } from './errors.js';
import { dietAllowsDish, dishHasAllergen, normalizeAllergens } from './rules.js';
import type { Dish, Diet, GeoPoint, Restaurant, User } from './types.js';
import { fuzzyWordMatch, VectorIndex, wordsOf } from './vector.js';

/** Concept tags that link dishes with different names but similar food (for example biryani and rice dishes). */
const DISH_CONCEPTS: { pattern: RegExp; tags: string[] }[] = [
  { pattern: /\bbiryani\b|\bfried rice\b|\bjeera rice\b|\blemon rice\b/i, tags: ['rice'] },
  { pattern: /\broll\b|\bkathi\b|\btikka\b|\bmanchurian\b|\bfry\b|\bkebab\b|\b65\b|\bchaat\b|\bpuri\b|\bvada\b|\bdabeli\b/i, tags: ['snack', 'starter'] },
  { pattern: /\bgulab jamun\b|\brasmalai\b|\bcustard\b|\bbrownie\b|\bchikki\b/i, tags: ['dessert', 'sweet'] },
  { pattern: /\bsalad\b|\bsprouts\b|\bquinoa\b|\bkhichdi\b/i, tags: ['healthy', 'light'] },
];

function conceptTags(text: string): string {
  const words = new Set(wordsOf(text));
  const tags = new Set<string>();
  for (const { pattern, tags: list } of DISH_CONCEPTS) {
    if (!pattern.test(text)) continue;
    for (const tag of list) if (!words.has(tag)) tags.add(tag);
  }
  return [...tags].join(' ');
}

/** In-memory vector index over dish names plus concept tags. Used when no dish matches the query words exactly. */
const dishIndex = new VectorIndex(dishes.map((d) => ({ id: d.id, text: `${d.name} ${conceptTags(d.name)}` })));

const DISH_VOCAB = [...new Set(dishes.flatMap((d) => wordsOf(d.name)))];

/** Replace misspelled query words with the closest dish-name words (for example "chiken" -> "chicken" and "hyderbadi" -> "hyderabadi"). */
function correctedTokens(tokens: string[]): string[] {
  const vocab = new Set(DISH_VOCAB);
  const out = new Set<string>();
  for (const t of tokens) {
    if (vocab.has(t)) continue;
    for (const w of DISH_VOCAB) {
      if (fuzzyWordMatch(t, w)) out.add(w);
      if (out.size >= 8) return [...out];
    }
  }
  return [...out];
}

/** Add corrected words and concept tags to a query so typos and category words can reach similar dishes. */
function expandQuery(query: string): string {
  const tokens = wordsOf(query).filter((t) => !DISH_QUERY_FILLERS.has(t));
  const extra = [conceptTags(query), ...correctedTokens(tokens)].filter(Boolean).join(' ');
  return extra ? `${query} ${extra}` : query;
}

/** Minimum cosine similarity for a dish to count as a semantic match. */
const SIMILAR_THRESHOLD = 0.2;
/** Extra score for each query word that fuzzy-matches a dish name word. */
const TOKEN_HIT_WEIGHT = 0.3;

export interface DishFilters {
  diet?: Diet;
  allergens?: string[];
  max_price?: number;
  max_eta?: number;
  min_rating?: number;
  spice_level?: number;
  min_spice?: number;
  max_spice?: number;
  jain?: boolean;
  q?: string;
  restaurant_id?: string;
  city?: string;
  open_only?: boolean;
}

export interface RestaurantFilters {
  city?: string;
  cuisine?: string;
  q?: string;
  min_rating?: number;
  max_eta?: number;
  open_only?: boolean;
  diet?: Diet;
  allergens?: string[];
  max_price?: number;
  sort?: 'rating' | 'eta' | 'price';
  limit?: number;
  offset?: number;
}

export interface DishSearchFilters extends DishFilters {
  sort?: 'rating' | 'price' | 'eta' | 'spice';
  limit?: number;
  offset?: number;
}

/** True when every query word matches the text, allowing plural and small typos. */
function matchesQuery(text: string, q: string): boolean {
  const hay = text.toLowerCase();
  const tokens = wordsOf(q);
  if (!tokens.length) return true;
  if (hay.includes(tokens.join(' '))) return true;
  const words = wordsOf(hay);
  return tokens.every((t) => words.some((w) => fuzzyWordMatch(t, w)));
}

/** Words that describe the request but are not part of a dish name. */
const DISH_QUERY_FILLERS = new Set([
  'dish', 'dishes', 'item', 'items', 'order', 'orders', 'food', 'type', 'types', 'different', 'available',
  'option', 'options', 'some', 'show', 'me', 'the', 'of', 'and', 'a', 'an', 'any', 'please', 'list', 'kind',
  'kinds', 'all', 'more', 'popular', 'want', 'need', 'give', 'veg', 'non', 'nonveg', 'vegetarian',
]);

/** Snack/starter dishes: rolls, tikka, manchurian, chilli, fry, chaat and similar, plus chicken and other non-veg dishes (also called starters in India). Tiffins and breakfast dishes are not starters. */
const STARTER_PATTERN = /roll|tikka|manchurian|chilli|fry|kebab|65|pakora|wings|momos|bites|fingers|crispy|chaat|puri|chicken|fish|mutton|prawn|egg|lamb|beef|pork/i;

const DESSERT_PATTERN = /gulab jamun|brownie|rasmalai|custard|chikki|halwa|kulfi|ice cream/i;
const TIFFIN_PATTERN = /idli|dosa|vada|upma|paratha|uttapam|poha/i;
const SEAFOOD_PATTERN = /fish|prawn|crab/i;

/** Category words mapped to dish name patterns used by this menu. */
const DISH_QUERY_ALIASES: Record<string, RegExp> = {
  starter: STARTER_PATTERN,
  starters: STARTER_PATTERN,
  appetizer: STARTER_PATTERN,
  appetizers: STARTER_PATTERN,
  snack: STARTER_PATTERN,
  snacks: STARTER_PATTERN,
  dessert: DESSERT_PATTERN,
  desserts: DESSERT_PATTERN,
  sweet: DESSERT_PATTERN,
  sweets: DESSERT_PATTERN,
  seafood: SEAFOOD_PATTERN,
  tiffin: TIFFIN_PATTERN,
  tiffins: TIFFIN_PATTERN,
  breakfast: TIFFIN_PATTERN,
  nashta: TIFFIN_PATTERN,
};

interface DishQuery {
  veg?: 'veg' | 'nonveg';
  tokens: string[];
}

function parseDishQuery(q: string): DishQuery {
  const lower = q.trim().toLowerCase();
  const nonveg = /\bnon[\s-]?veg(?:etarian)?\b|\bnonvej\b|\bnonveg\b/.test(lower);
  const rest = lower.replace(/\bnon[\s-]?veg(?:etarian)?\b/g, ' ');
  const veg = !nonveg && /\b(?:veg|vegetarian|vej|vegg)\b/.test(rest);
  const tokens = rest.split(/[^a-z0-9]+/).filter((t) => t.length > 0 && !DISH_QUERY_FILLERS.has(t));
  return { veg: nonveg ? 'nonveg' : veg ? 'veg' : undefined, tokens };
}

/** Alias lookup that also tolerates small typos in the category word (for example "startr" or "dessrt"). */
function aliasFor(token: string): RegExp | undefined {
  const direct = DISH_QUERY_ALIASES[token];
  if (direct) return direct;
  for (const key of Object.keys(DISH_QUERY_ALIASES)) {
    if (fuzzyWordMatch(token, key)) return DISH_QUERY_ALIASES[key];
  }
  return undefined;
}

/** Share of query words that fuzzy-match a word in the dish name (typos count as a match). */
function tokenHitRatio(dish: Dish, tokens: string[]): number {
  if (!tokens.length) return 0;
  const words = wordsOf(dish.name);
  let hits = 0;
  for (const t of tokens) {
    if (words.some((w) => fuzzyWordMatch(t, w))) hits++;
  }
  return hits / tokens.length;
}

/** Vector score for one dish, plus a boost for each query word found in its name. */
function semanticScore(dish: Dish, semanticQuery: string, tokens: string[]): number {
  return dishIndex.score(semanticQuery, dish.id) + TOKEN_HIT_WEIGHT * tokenHitRatio(dish, tokens);
}

interface SortableDish {
  price: number;
  rating: number;
  spice_level: number;
  eta_minutes: number;
}

/** Sort presented dishes by the requested field, with rating as the tie-breaker. */
function sortDishes<T extends SortableDish>(items: T[], sort: DishSearchFilters['sort']): T[] {
  return [...items].sort((a, b) => {
    if (sort === 'price') return a.price - b.price || b.rating - a.rating;
    if (sort === 'eta') return a.eta_minutes - b.eta_minutes || b.rating - a.rating;
    if (sort === 'spice') return b.spice_level - a.spice_level || b.rating - a.rating;
    return b.rating - a.rating || a.eta_minutes - b.eta_minutes;
  });
}

function dishQueryMatches(dish: Dish, parsed: DishQuery): boolean {
  if (parsed.veg === 'veg' && dish.veg_type !== 'veg') return false;
  if (parsed.veg === 'nonveg' && dish.veg_type !== 'nonveg') return false;
  const hay = dish.name.toLowerCase();
  const words = wordsOf(hay);
  return parsed.tokens.every((t) => {
    if (words.some((w) => fuzzyWordMatch(t, w))) return true;
    const alias = aliasFor(t);
    return alias ? alias.test(hay) : false;
  });
}

/** All filters except the text query. */
function dishMatchesBase(dish: Dish, filters: DishFilters, destination: GeoPoint): boolean {
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (!restaurant) return false;
  if (filters.city && restaurant.city.toLowerCase() !== filters.city.toLowerCase()) return false;
  if (filters.restaurant_id && dish.restaurant_id !== filters.restaurant_id) return false;
  if (filters.open_only && !restaurant.is_open) return false;
  const diet = filters.diet;
  if (diet && !dietAllowsDish(diet, dish)) return false;
  if (filters.allergens?.length && dishHasAllergen(dish, filters.allergens).length) return false;
  if (filters.jain === true && !(dish.veg_type === 'veg' && dish.jain_friendly)) return false;
  if (filters.max_price !== undefined && dish.price > filters.max_price) return false;
  if (filters.min_rating !== undefined && dish.rating < filters.min_rating) return false;
  if (filters.spice_level !== undefined && dish.spice_level !== filters.spice_level) return false;
  if (filters.min_spice !== undefined && dish.spice_level < filters.min_spice) return false;
  if (filters.max_spice !== undefined && dish.spice_level > filters.max_spice) return false;
  if (filters.max_eta !== undefined) {
    if (deliveryEta(restaurant, destination, dish.prep_minutes) > filters.max_eta) return false;
  }
  return true;
}

function dishMatches(dish: Dish, filters: DishFilters, destination: GeoPoint): boolean {
  if (!dishMatchesBase(dish, filters, destination)) return false;
  if (filters.q && !dishQueryMatches(dish, parseDishQuery(filters.q))) return false;
  return true;
}

export function presentDish(dish: Dish, destination: GeoPoint) {
  const restaurant = restaurantById.get(dish.restaurant_id)!;
  const travel = travelMinutes(restaurant, destination);
  return {
    ...dish,
    restaurant_name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    restaurant_open: restaurant.is_open,
    travel_minutes: travel,
    eta_minutes: Math.round(dish.prep_minutes + travel),
  };
}

/** Safe default: the user's own diet and allergens always apply. Extra allergens can be added, never removed. */
export function effectiveProfile(user: Pick<User, 'diet' | 'allergens'>, extraAllergens?: string[]): { diet: Diet; allergens: string[] } {
  const merged = new Set<string>([...user.allergens, ...normalizeAllergens(extraAllergens ?? [])]);
  return { diet: user.diet, allergens: [...merged].sort() };
}

export function searchDishes(user: User, filters: DishSearchFilters) {
  const destination = user.address;
  const profile = effectiveProfile(user, filters.allergens);
  const city = filters.city ?? user.city;
  const { q, ...rest } = filters;
  const safeFilters: DishFilters = { ...rest, city, diet: profile.diet, allergens: profile.allergens };
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);
  const query = q?.trim();
  const parsed = query ? parseDishQuery(query) : null;

  const candidates: { dish: Dish; eta: number }[] = [];
  for (const dish of dishById.values()) {
    if (dishMatchesBase(dish, safeFilters, destination)) {
      const restaurant = restaurantById.get(dish.restaurant_id)!;
      candidates.push({ dish, eta: deliveryEta(restaurant, destination, dish.prep_minutes) });
    }
  }

  let matched: { dish: Dish; score?: number }[] = candidates;
  let matchMode: 'all' | 'exact' | 'similar' = 'all';

  if (parsed && query) {
    const exact = candidates.filter((c) => dishQueryMatches(c.dish, parsed));
    if (exact.length) {
      matched = exact;
      matchMode = 'exact';
    } else if (parsed.tokens.length) {
      // No dish has these words in its name: use the vector index to show the closest dishes.
      const semanticQuery = expandQuery(query);
      matched = candidates
        .map((c) => ({ dish: c.dish, score: semanticScore(c.dish, semanticQuery, parsed.tokens) }))
        .filter((c) => (c.score ?? 0) >= SIMILAR_THRESHOLD)
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.dish.rating - a.dish.rating);
      matchMode = 'similar';
    } else {
      matched = exact;
      matchMode = 'exact';
    }
  }

  let dishes = matched.map((m) => presentDish(m.dish, destination));
  if (matchMode !== 'similar') dishes = sortDishes(dishes, filters.sort ?? 'rating');

  const page = dishes.slice(offset, offset + limit);
  return {
    dishes: page,
    count: page.length,
    total: dishes.length,
    applied: { diet: profile.diet, allergens: profile.allergens, city, query: query ?? null, match: matchMode },
  };
}

export function getDishForUser(user: User, dishId: string) {
  const dish = dishById.get(dishId);
  if (!dish) throw new ApiError(404, 'DISH_NOT_FOUND', `Dish ${dishId} does not exist.`);
  const restaurant = restaurantById.get(dish.restaurant_id)!;
  const destination = user.address;
  return {
    ...presentDish(dish, destination),
    restaurant_description: restaurant.description,
  };
}

export function presentRestaurant(restaurant: Restaurant, destination: GeoPoint, dishPool?: Dish[]) {
  const travel = travelMinutes(restaurant, destination);
  const pool = dishPool ?? dishesByRestaurant.get(restaurant.id) ?? [];
  const minPrep = pool.length ? Math.min(...pool.map((d) => d.prep_minutes)) : 0;
  return {
    ...restaurant,
    travel_minutes: travel,
    eta_minutes: travel + minPrep,
    matching_dish_count: pool.length,
    lowest_price: pool.length ? Math.min(...pool.map((d) => d.price)) : null,
  };
}

export function searchRestaurants(user: User, filters: RestaurantFilters) {
  const destination = user.address;
  const city = (filters.city ?? user.city).trim().toLowerCase();
  const profile = effectiveProfile(user, filters.allergens);
  const limit = Math.min(Math.max(filters.limit ?? 10, 1), 50);
  const offset = Math.max(filters.offset ?? 0, 0);

  const dishFilters: DishFilters = {
    diet: profile.diet,
    allergens: profile.allergens,
    max_price: filters.max_price,
    max_eta: filters.max_eta,
  };

  let rows = restaurants
    .filter((r) => r.city.toLowerCase() === city)
    .filter((r) => !filters.open_only || r.is_open)
    .filter((r) => !filters.cuisine || r.cuisine.toLowerCase().includes(filters.cuisine.trim().toLowerCase()))
    .filter((r) => {
      if (!filters.q) return true;
      return matchesQuery(r.name, filters.q) || matchesQuery(r.cuisine, filters.q);
    })
    .filter((r) => filters.min_rating === undefined || r.rating >= filters.min_rating)
    .map((r) => {
      const pool = (dishesByRestaurant.get(r.id) ?? []).filter((d) => dishMatches(d, dishFilters, destination));
      return { restaurant: r, pool };
    })
    .filter(({ pool }) => pool.length > 0)
    .map(({ restaurant, pool }) => presentRestaurant(restaurant, destination, pool));

  if (filters.max_eta !== undefined) rows = rows.filter((r) => r.eta_minutes <= filters.max_eta!);

  rows = [...rows].sort((a, b) => {
    if (filters.sort === 'eta') return a.eta_minutes - b.eta_minutes || b.rating - a.rating;
    if (filters.sort === 'price') return (a.lowest_price ?? 0) - (b.lowest_price ?? 0) || b.rating - a.rating;
    return b.rating - a.rating || a.eta_minutes - b.eta_minutes;
  });

  const page = rows.slice(offset, offset + limit);
  return {
    restaurants: page,
    count: page.length,
    total: rows.length,
    applied: { city: filters.city ?? user.city, diet: profile.diet, allergens: profile.allergens },
  };
}

export function getRestaurantWithEta(user: User, restaurantId: string) {
  const restaurant = restaurantById.get(restaurantId);
  if (!restaurant) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} does not exist.`);
  return presentRestaurant(restaurant, user.address);
}

export function getMenu(
  user: User,
  restaurantId: string,
  filters: { q?: string; max_price?: number; max_eta?: number; spice_level?: number; min_spice?: number; max_spice?: number; sort?: 'rating' | 'price' | 'eta' | 'spice' } = {},
) {
  const restaurant = restaurantById.get(restaurantId);
  if (!restaurant) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} does not exist.`);
  const destination = user.address;
  const travel = travelMinutes(restaurant, destination);
  const profile = effectiveProfile(user);
  const all = dishesByRestaurant.get(restaurant.id) ?? [];
  const parsedQ = filters.q ? parseDishQuery(filters.q) : null;
  const base = all
    .filter((d) => dietAllowsDish(profile.diet, d))
    .filter((d) => !dishHasAllergen(d, profile.allergens).length)
    .filter((d) => filters.max_price === undefined || d.price <= filters.max_price)
    .filter((d) => filters.spice_level === undefined || d.spice_level === filters.spice_level)
    .filter((d) => filters.min_spice === undefined || d.spice_level >= filters.min_spice)
    .filter((d) => filters.max_spice === undefined || d.spice_level <= filters.max_spice)
    .filter((d) => filters.max_eta === undefined || Math.round(d.prep_minutes + travel) <= filters.max_eta);

  const exact = parsedQ ? base.filter((d) => dishQueryMatches(d, parsedQ)) : base;
  let picked = exact;
  let matchMode: 'all' | 'exact' | 'similar' = parsedQ ? 'exact' : 'all';
  if (parsedQ && filters.q && !exact.length && parsedQ.tokens.length) {
    const semanticQuery = expandQuery(filters.q);
    picked = base
      .map((d) => ({ d, score: semanticScore(d, semanticQuery, parsedQ.tokens) }))
      .filter((x) => x.score >= SIMILAR_THRESHOLD)
      .sort((a, b) => b.score - a.score || b.d.rating - a.d.rating)
      .map((x) => x.d);
    matchMode = 'similar';
  }
  let items = picked.map((d) => presentDish(d, destination));
  if (matchMode !== 'similar') items = sortDishes(items, filters.sort ?? 'rating');

  return {
    restaurant: presentRestaurant(restaurant, destination, all),
    items,
    count: items.length,
    total_on_menu: all.length,
    applied: { diet: profile.diet, allergens: profile.allergens, query: filters.q ?? null, match: matchMode },
  };
}
