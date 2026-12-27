import { createHash } from 'node:crypto';
import { DELIVERY_FEE, MAX_ITEM_QTY, TAX_RATE } from './config.js';
import { deliveryEta, dishById, restaurantById, travelMinutes } from './data.js';
import { ApiError } from './errors.js';
import { assertDishAllowed } from './rules.js';
import { db, save } from './store.js';
import type { Cart, User } from './types.js';

export function getOrCreateCart(userId: string): Cart {
  let cart = db.carts.find((c) => c.user_id === userId);
  if (!cart) {
    cart = { user_id: userId, restaurant_id: null, items: [], updated_at: new Date().toISOString() };
    db.carts.push(cart);
  }
  return cart;
}

/** Order totals from item lines. Delivery fee and tax are 0 in this version. */
export function totalsFor(subtotal: number) {
  const tax = Math.round(subtotal * TAX_RATE);
  return { subtotal, delivery_fee: DELIVERY_FEE, tax, total: subtotal + DELIVERY_FEE + tax };
}

export function cartHash(cart: Cart, { line, city, lat, lng }: User['address']): string {
  const items = [...cart.items]
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
    .map((i) => `${i.dish_id}:${i.qty}`)
    .join(',');
  return createHash('sha256').update(JSON.stringify([cart.restaurant_id, items, line, city, lat, lng])).digest('hex');
}

export function cartSummary(user: User) {
  const cart = getOrCreateCart(user.id);
  const restaurant = cart.restaurant_id ? restaurantById.get(cart.restaurant_id) : undefined;
  const destination = user.address;
  const travel = restaurant ? travelMinutes(restaurant, destination) : 0;

  const items = cart.items
    .map((item) => {
      const dish = dishById.get(item.dish_id);
      if (!dish) return null;
      return {
        dish_id: dish.id,
        name: dish.name,
        qty: item.qty,
        price: dish.price,
        line_total: dish.price * item.qty,
        veg_type: dish.veg_type,
        jain_friendly: dish.jain_friendly,
        spice_level: dish.spice_level,
        allergens: dish.allergens,
        prep_minutes: dish.prep_minutes,
        rating: dish.rating,
        eta_minutes: restaurant ? Math.round(dish.prep_minutes + travel) : 0,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const maxPrep = items.length ? Math.max(...items.map((i) => i.prep_minutes)) : 0;
  return {
    user_id: user.id,
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          cuisine: restaurant.cuisine,
          rating: restaurant.rating,
          is_open: restaurant.is_open,
          eta_minutes: Math.round(maxPrep + travel),
        }
      : null,
    items,
    item_count: items.reduce((n, i) => n + i.qty, 0),
    ...totalsFor(subtotal),
    eta_minutes: restaurant ? deliveryEta(restaurant, destination, maxPrep) : 0,
    updated_at: cart.updated_at,
  };
}

function checkQty(qty: number): number {
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_ITEM_QTY) {
    throw new ApiError(400, 'INVALID_QTY', `Quantity must be a whole number from 1 to ${MAX_ITEM_QTY}.`);
  }
  return qty;
}

export function addToCart(user: User, dishId: string, qty = 1) {
  checkQty(qty);
  const dish = dishById.get(dishId);
  if (!dish) throw new ApiError(404, 'DISH_NOT_FOUND', `Dish ${dishId} does not exist.`);
  const restaurant = restaurantById.get(dish.restaurant_id);
  if (!restaurant) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', `Restaurant for dish ${dishId} was not found.`);

  // Guardrail: diet and allergens are checked in code for every caller.
  assertDishAllowed(user, dish);

  if (!restaurant.is_open) {
    throw new ApiError(409, 'RESTAURANT_CLOSED', `${restaurant.name} (${restaurant.id}) is closed right now and cannot take orders.`);
  }

  const cart = getOrCreateCart(user.id);

  if (cart.restaurant_id && cart.restaurant_id !== restaurant.id && cart.items.length > 0) {
    const current = restaurantById.get(cart.restaurant_id);
    throw new ApiError(
      409,
      'CART_RESTAURANT_MISMATCH',
      `Cart has items from ${current?.name ?? cart.restaurant_id} (${cart.restaurant_id}). Clear the cart before adding from ${restaurant.name} (${restaurant.id}).`,
      { cart_restaurant_id: cart.restaurant_id, new_restaurant_id: restaurant.id },
    );
  }

  cart.restaurant_id = restaurant.id;
  const existing = cart.items.find((i) => i.dish_id === dishId);
  if (existing) {
    const next = existing.qty + qty;
    if (next > MAX_ITEM_QTY) throw new ApiError(400, 'INVALID_QTY', `Quantity cannot be more than ${MAX_ITEM_QTY}.`);
    existing.qty = next;
  } else {
    cart.items.push({ dish_id: dishId, qty });
  }
  cart.updated_at = new Date().toISOString();
  save();
  return cartSummary(user);
}

export function updateCartItem(user: User, dishId: string, qty: number) {
  if (!Number.isInteger(qty) || qty < 0 || qty > MAX_ITEM_QTY) {
    throw new ApiError(400, 'INVALID_QTY', `Quantity must be a whole number from 0 to ${MAX_ITEM_QTY}.`);
  }
  const cart = getOrCreateCart(user.id);
  const existing = cart.items.find((i) => i.dish_id === dishId);
  if (!existing) throw new ApiError(404, 'CART_ITEM_NOT_FOUND', `Dish ${dishId} is not in the cart.`);
  if (qty === 0) cart.items = cart.items.filter((i) => i.dish_id !== dishId);
  else existing.qty = qty;
  if (cart.items.length === 0) cart.restaurant_id = null;
  cart.updated_at = new Date().toISOString();
  save();
  return cartSummary(user);
}

export function removeCartItem(user: User, dishId: string) {
  const cart = getOrCreateCart(user.id);
  if (!cart.items.some((i) => i.dish_id === dishId)) {
    throw new ApiError(404, 'CART_ITEM_NOT_FOUND', `Dish ${dishId} is not in the cart.`);
  }
  cart.items = cart.items.filter((i) => i.dish_id !== dishId);
  if (cart.items.length === 0) cart.restaurant_id = null;
  cart.updated_at = new Date().toISOString();
  save();
  return cartSummary(user);
}

export function clearCart(user: User) {
  const cart = getOrCreateCart(user.id);
  cart.items = [];
  cart.restaurant_id = null;
  cart.updated_at = new Date().toISOString();
  save();
  return cartSummary(user);
}

