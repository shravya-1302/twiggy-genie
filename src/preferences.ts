/**
 * Preference memory (bonus G2): the user's usual order, derived from their own past orders.
 * Nothing is stored in a model: the answer always comes from orders in the store, so it
 * stays correct after a diet or allergen change (unsafe or missing items are marked).
 */
import { dishById, restaurantById } from './data.js';
import { dishViolationReason } from './rules.js';
import { db } from './store.js';
import type { Order, User } from './types.js';

export interface OrderHistoryOptions {
  /** Restaurant name or id to focus on, e.g. "Meghana". Empty means all restaurants. */
  restaurant?: string;
  /** Number of recent orders to return (1 to 20). Defaults to 5. */
  limit?: number;
}

const MAX_HISTORY_LIMIT = 20;
const DEFAULT_HISTORY_LIMIT = 5;

function matchesRestaurant(order: Order, filter: string): boolean {
  if (!filter) return true;
  const f = filter.toLowerCase();
  return order.restaurant_id.toLowerCase() === f || order.restaurant_name.toLowerCase().includes(f);
}

/** Dish ids and quantities as a stable key, e.g. "D0001:2|D0002:1". */
function basketKey(order: Order): string {
  return order.items
    .map((i) => `${i.dish_id}:${i.qty}`)
    .sort()
    .join('|');
}

/** Newest order first. */
function byNewest(a: Order, b: Order): number {
  return Date.parse(b.placed_at) - Date.parse(a.placed_at);
}

interface Basket {
  order: Order;
  count: number;
  last_ordered_at: string;
}

/** Most ordered basket of the given orders. Ties go to the most recent. */
function usualBasket(orders: Order[]): Basket | null {
  const groups = new Map<string, Basket>();
  for (const order of orders) {
    const key = basketKey(order);
    const found = groups.get(key);
    if (!found) {
      groups.set(key, { order, count: 1, last_ordered_at: order.placed_at });
    } else {
      found.count += 1;
      if (Date.parse(order.placed_at) >= Date.parse(found.last_ordered_at)) {
        found.order = order;
        found.last_ordered_at = order.placed_at;
      }
    }
  }
  return (
    [...groups.values()].sort((a, b) => b.count - a.count || byNewest(a.order, b.order))[0] ?? null
  );
}

/** The restaurant with the most past orders. Ties go to the most recent order. */
function usualRestaurant(orders: Order[]): Order[] | null {
  const byRestaurant = new Map<string, Order[]>();
  for (const order of orders) {
    const list = byRestaurant.get(order.restaurant_id) ?? [];
    list.push(order);
    byRestaurant.set(order.restaurant_id, list);
  }
  return (
    [...byRestaurant.values()].sort(
      (a, b) => b.length - a.length || byNewest(a[0], b[0]),
    )[0] ?? null
  );
}

function summarizeOrder(order: Order) {
  return {
    id: order.id,
    restaurant: { id: order.restaurant_id, name: order.restaurant_name },
    items: order.items.map((i) => ({
      dish_id: i.dish_id,
      name: i.name,
      qty: i.qty,
      price: i.price,
    })),
    total: order.total,
    status: order.status,
    placed_at: order.placed_at,
    cancelled: order.status === 'CANCELLED',
  };
}

/**
 * Build the usual order for the user from the non-cancelled orders of the chosen restaurant.
 * Each item is re-checked against the current dataset and the current diet/allergen profile.
 */
function presentUsual(user: User, orders: Order[]) {
  const restaurantOrders = usualRestaurant(orders);
  const basket = restaurantOrders ? usualBasket(restaurantOrders) : null;
  if (!basket) return null;

  const restaurant = restaurantById.get(basket.order.restaurant_id);
  const items = basket.order.items.map((item) => {
    const dish = dishById.get(item.dish_id);
    const price = dish?.price ?? item.price;
    const issue = dish
      ? dishViolationReason(user, dish)
      : 'this dish is no longer on the menu';
    return {
      dish_id: item.dish_id,
      name: dish?.name ?? item.name,
      qty: item.qty,
      price,
      line_total: price * item.qty,
      available: !!dish,
      issue,
    };
  });

  const isOpen = restaurant?.is_open ?? false;
  const allSafe = items.every((i) => i.available && !i.issue);
  const blockedReason = !isOpen
    ? 'the restaurant is closed right now'
    : !allSafe
      ? 'some items are unavailable or conflict with the current diet or allergen profile'
      : null;

  return {
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          cuisine: restaurant.cuisine,
          is_open: restaurant.is_open,
        }
      : {
          id: basket.order.restaurant_id,
          name: basket.order.restaurant_name,
          city: null,
          cuisine: null,
          is_open: false,
        },
    items,
    times_ordered: basket.count,
    last_ordered_at: basket.last_ordered_at,
    total: items.reduce((sum, i) => sum + i.line_total, 0),
    can_reorder: isOpen && allSafe,
    blocked_reason: blockedReason,
  };
}

/**
 * Past orders and the usual order of one user (always filtered by user id, so no other
 * user's orders can appear). Cancelled orders show in the history but never form a usual.
 */
export function getOrderHistory(user: User, opts: OrderHistoryOptions = {}) {
  const filter = (opts.restaurant ?? '').trim();
  const rawLimit = Number.isFinite(opts.limit) ? Math.trunc(opts.limit as number) : DEFAULT_HISTORY_LIMIT;
  const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(1, rawLimit));

  const ownOrders = db.orders.filter((o) => o.user_id === user.id);
  const matching = ownOrders.filter((o) => matchesRestaurant(o, filter)).sort(byNewest);
  const placed = matching.filter((o) => o.status !== 'CANCELLED');

  const usual = presentUsual(user, placed);

  const favoriteMap = new Map<string, { id: string; name: string; order_count: number; last_ordered_at: string }>();
  for (const order of placed) {
    const found = favoriteMap.get(order.restaurant_id);
    if (!found) {
      favoriteMap.set(order.restaurant_id, {
        id: order.restaurant_id,
        name: order.restaurant_name,
        order_count: 1,
        last_ordered_at: order.placed_at,
      });
    } else {
      found.order_count += 1;
      if (Date.parse(order.placed_at) > Date.parse(found.last_ordered_at)) found.last_ordered_at = order.placed_at;
    }
  }
  const favoriteRestaurants = [...favoriteMap.values()].sort(
    (a, b) => b.order_count - a.order_count || Date.parse(b.last_ordered_at) - Date.parse(a.last_ordered_at),
  );

  let note: string;
  if (!ownOrders.length) note = 'This user has no past orders yet, so there is no usual order.';
  else if (filter && !matching.length) note = `No past orders match the restaurant "${filter}".`;
  else if (!usual) note = 'No completed past order was found for this filter.';
  else if (!usual.can_reorder) note = `The usual order cannot be reordered as-is: ${usual.blocked_reason}. Do not add items that have an issue.`;
  else note = 'The usual order is available and safe for the current profile.';

  return {
    has_history: ownOrders.length > 0,
    city: user.city,
    usual,
    favorite_restaurants: favoriteRestaurants,
    orders: matching.slice(0, limit).map(summarizeOrder),
    note,
  };
}
