import { CONFIRMATION_TTL_MS, HIGH_VALUE_LIMIT, SIM_SPEED } from './config.js';
import { deliveryEta, dishById, restaurantById } from './data.js';
import { ApiError } from './errors.js';
import { assertDishAllowed } from './rules.js';
import {
  cartHash,
  cartSummary,
  clearCart,
  getOrCreateCart,
  totalsFor,
} from './cart.js';
import { createConfirmation, db, findConfirmation, findOrder, nextOrderId, save } from './store.js';
import type { Order, OrderItem, OrderStatus, TimelineEntry, User } from './types.js';

/** Seconds from PLACED (at SIM_SPEED = 1) when each status is reached. */
export const SIM_TIMELINE: { status: OrderStatus; seconds: number }[] = [
  { status: 'PLACED', seconds: 0 },
  { status: 'ACCEPTED', seconds: 3 },
  { status: 'PREPARING', seconds: 8 },
  { status: 'OUT_FOR_DELIVERY', seconds: 15 },
  { status: 'DELIVERED', seconds: 30 },
];

/** Every order status in lifecycle order, including the final cancelled state. */
export const ORDER_STATUSES: OrderStatus[] = [...SIM_TIMELINE.map((s) => s.status), 'CANCELLED'];

const STATUS_INDEX = new Map<OrderStatus, number>(SIM_TIMELINE.map((s, i) => [s.status, i]));
const ACTIVE_STATUSES = new Set<OrderStatus>(SIM_TIMELINE.map((s) => s.status).filter((s) => s !== 'DELIVERED'));

/** True while the order can still move forward (everything before DELIVERED). */
export function isActiveStatus(status: OrderStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

/** Advance one order along the lifecycle based on elapsed time. Returns true when the status changed. */
export function advanceOrder(order: Order, now = Date.now()): boolean {
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return false;
  const placedMs = Date.parse(order.placed_at);
  const elapsedSimSeconds = ((now - placedMs) / 1000) * SIM_SPEED;
  let currentIdx = STATUS_INDEX.get(order.status) ?? 0;
  let changed = false;

  for (let i = currentIdx + 1; i < SIM_TIMELINE.length; i++) {
    const step = SIM_TIMELINE[i];
    if (elapsedSimSeconds < step.seconds) break;
    const at = new Date(placedMs + (step.seconds / SIM_SPEED) * 1000).toISOString();
    const entry: TimelineEntry = { status: step.status, at };
    // Keep the timeline ordered even if an earlier step was skipped.
    order.timeline.push(entry);
    order.status = step.status;
    order.updated_at = at;
    currentIdx = i;
    changed = true;
  }
  return changed;
}

export function advanceAllOrders(now = Date.now()): boolean {
  let changed = false;
  for (const order of db.orders) {
    if (isActiveStatus(order.status) && advanceOrder(order, now)) changed = true;
  }
  if (changed) save();
  return changed;
}

export function startSimulator(intervalMs = 400): NodeJS.Timeout {
  const timer = setInterval(() => advanceAllOrders(), intervalMs);
  timer.unref?.();
  return timer;
}

function findOwnedOrder(user: User, orderId: string): Order {
  const order = findOrder(orderId);
  if (!order || order.user_id !== user.id) {
    throw new ApiError(404, 'ORDER_NOT_FOUND', `Order ${orderId} was not found.`);
  }
  return order;
}

export function presentOrder(order: Order, now = Date.now()) {
  advanceOrder(order, now);
  const idx = STATUS_INDEX.get(order.status) ?? -1;
  let minutes_remaining: number | null = null;
  if (isActiveStatus(order.status)) {
    const elapsedMin = (now - Date.parse(order.placed_at)) / 60000;
    minutes_remaining = Math.max(0, Math.ceil(order.eta_minutes - elapsedMin));
  }
  return {
    ...order,
    status_index: idx,
    progress: order.status === 'CANCELLED' ? 0 : idx >= 0 ? Math.round((idx / (SIM_TIMELINE.length - 1)) * 100) : 0,
    minutes_remaining,
  };
}

export function previewOrder(user: User) {
  const cart = getOrCreateCart(user.id);
  if (!cart.items.length || !cart.restaurant_id) {
    throw new ApiError(400, 'CART_EMPTY', 'Cart is empty. Add dishes before previewing an order.');
  }
  const restaurant = restaurantById.get(cart.restaurant_id);
  if (!restaurant) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${cart.restaurant_id} was not found.`);
  if (!restaurant.is_open) {
    throw new ApiError(409, 'RESTAURANT_CLOSED', `${restaurant.name} (${restaurant.id}) is closed right now and cannot take orders.`);
  }

  // Re-check every cart line against the current profile before quoting a confirmation.
  for (const item of cart.items) {
    const dish = dishById.get(item.dish_id);
    if (!dish) throw new ApiError(404, 'DISH_NOT_FOUND', `Dish ${item.dish_id} no longer exists.`);
    assertDishAllowed(user, dish);
  }

  const summary = cartSummary(user);
  const requires_high_value_confirmation = summary.total > HIGH_VALUE_LIMIT;
  const confirmation = createConfirmation(user.id, cartHash(cart, user.address), restaurant.id, summary.total, CONFIRMATION_TTL_MS);

  return {
    confirmation_id: confirmation.id,
    expires_at: confirmation.expires_at,
    expires_in_seconds: Math.round(CONFIRMATION_TTL_MS / 1000),
    restaurant: summary.restaurant,
    items: summary.items,
    item_count: summary.item_count,
    subtotal: summary.subtotal,
    delivery_fee: summary.delivery_fee,
    tax: summary.tax,
    total: summary.total,
    eta_minutes: summary.eta_minutes,
    high_value_limit: HIGH_VALUE_LIMIT,
    requires_high_value_confirmation,
    status: 'PREVIEW',
  };
}

export function placeOrder(user: User, confirmationId: string, confirmHighValue = false) {
  if (!confirmationId || typeof confirmationId !== 'string') {
    throw new ApiError(400, 'CONFIRMATION_REQUIRED', 'A confirmation_id from preview_order is required to place an order.');
  }
  const confirmation = findConfirmation(confirmationId);
  if (!confirmation || confirmation.user_id !== user.id) {
    throw new ApiError(400, 'INVALID_CONFIRMATION', 'Confirmation id is not valid for this user. Run preview_order first.');
  }
  if (confirmation.used) {
    throw new ApiError(409, 'CONFIRMATION_USED', 'This confirmation id was already used.', { order_id: confirmation.order_id });
  }
  if (Date.parse(confirmation.expires_at) < Date.now()) {
    throw new ApiError(400, 'CONFIRMATION_EXPIRED', 'Confirmation id has expired. Run preview_order again.');
  }

  const cart = getOrCreateCart(user.id);
  if (!cart.items.length || !cart.restaurant_id) {
    throw new ApiError(409, 'CONFIRMATION_STALE', 'Cart is empty. Run preview_order again.');
  }
  if (cartHash(cart, user.address) !== confirmation.cart_hash || cart.restaurant_id !== confirmation.restaurant_id) {
    throw new ApiError(409, 'CONFIRMATION_STALE', 'Cart or delivery address changed after the preview. Run preview_order again.');
  }

  const restaurant = restaurantById.get(cart.restaurant_id);
  if (!restaurant) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${cart.restaurant_id} was not found.`);
  if (!restaurant.is_open) {
    throw new ApiError(409, 'RESTAURANT_CLOSED', `${restaurant.name} (${restaurant.id}) is closed right now and cannot take orders.`);
  }

  const items: OrderItem[] = [];
  let maxPrep = 0;
  for (const item of cart.items) {
    const dish = dishById.get(item.dish_id);
    if (!dish) throw new ApiError(404, 'DISH_NOT_FOUND', `Dish ${item.dish_id} no longer exists.`);
    assertDishAllowed(user, dish);
    items.push({
      dish_id: dish.id,
      name: dish.name,
      price: dish.price,
      qty: item.qty,
      veg_type: dish.veg_type,
      spice_level: dish.spice_level,
      allergens: dish.allergens,
      line_total: dish.price * item.qty,
    });
    maxPrep = Math.max(maxPrep, dish.prep_minutes);
  }

  const { subtotal, delivery_fee, tax, total } = totalsFor(items.reduce((sum, i) => sum + i.line_total, 0));

  if (total !== confirmation.total) {
    throw new ApiError(409, 'CONFIRMATION_STALE', 'Total changed after the preview. Run preview_order again.');
  }

  if (total > HIGH_VALUE_LIMIT && !confirmHighValue) {
    // Confirmation id is still valid; the caller must ask the user again for high-value orders.
    throw new ApiError(
      409,
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `Order total ₹${total} is above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm again, then call place_order with confirm_high_value=true and the same confirmation_id.`,
      { total, high_value_limit: HIGH_VALUE_LIMIT, confirmation_id: confirmation.id, requires_high_value_confirmation: true },
    );
  }

  const now = new Date();
  const order: Order = {
    id: nextOrderId(),
    user_id: user.id,
    restaurant_id: restaurant.id,
    restaurant_name: restaurant.name,
    items,
    subtotal,
    delivery_fee,
    tax,
    total,
    status: 'PLACED',
    eta_minutes: deliveryEta(restaurant, user.address, maxPrep),
    address: user.address,
    placed_at: now.toISOString(),
    updated_at: now.toISOString(),
    timeline: [{ status: 'PLACED', at: now.toISOString() }],
    confirmation_id: confirmation.id,
  };

  db.orders.push(order);
  confirmation.used = true;
  confirmation.order_id = order.id;
  clearCart(user);
  save();
  return presentOrder(order);
}

export function trackOrder(user: User, orderId: string) {
  const order = findOwnedOrder(user, orderId);
  return presentOrder(order);
}

/** Latest order of the user (optionally only active ones). */
export function latestOrder(user: User, activeOnly = false) {
  const now = Date.now();
  const orders = db.orders
    .filter((o) => o.user_id === user.id)
    .sort((a, b) => Date.parse(b.placed_at) - Date.parse(a.placed_at));
  const latest = orders.find((order) => {
    if (!activeOnly) return true;
    if (advanceOrder(order, now)) save();
    return isActiveStatus(order.status);
  });
  if (!latest) {
    throw new ApiError(
      404,
      'ORDER_NOT_FOUND',
      activeOnly ? 'No active order found for this user.' : 'No orders found for this user yet.',
    );
  }
  return presentOrder(latest, now);
}

export function listOrders(user: User) {
  const orders = db.orders
    .filter((o) => o.user_id === user.id)
    .map((o) => presentOrder(o))
    .sort((a, b) => Date.parse(b.placed_at) - Date.parse(a.placed_at));
  return { orders, count: orders.length };
}

export function cancelOrder(user: User, orderId: string, reason?: string) {
  const order = findOwnedOrder(user, orderId);
  advanceOrder(order);
  if (order.status === 'CANCELLED') {
    throw new ApiError(409, 'ALREADY_CANCELLED', 'Order is already cancelled.');
  }
  if (order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') {
    throw new ApiError(409, 'CANNOT_CANCEL', `Order is already ${order.status} and cannot be cancelled.`);
  }
  const now = new Date().toISOString();
  order.status = 'CANCELLED';
  order.updated_at = now;
  if (reason) order.cancel_reason = reason;
  order.timeline.push({ status: 'CANCELLED', at: now });
  save();
  return presentOrder(order);
}
