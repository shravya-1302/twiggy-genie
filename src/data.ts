import fs from 'node:fs';
import path from 'node:path';
import { DATASET_DIR, TRAVEL_SPEED_KMH } from './config.js';
import type { Address, Dish, GeoPoint, Restaurant } from './types.js';

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(path.join(DATASET_DIR, file), 'utf8')) as T;
}

export const restaurants: Restaurant[] = readJson<Restaurant[]>('restaurants.json');
export const dishes: Dish[] = readJson<Dish[]>('dishes.json');

export const restaurantById = new Map<string, Restaurant>(restaurants.map((r) => [r.id, r]));
export const dishById = new Map<string, Dish>(dishes.map((d) => [d.id, d]));
export const dishesByRestaurant = new Map<string, Dish[]>();
for (const d of dishes) {
  const list = dishesByRestaurant.get(d.restaurant_id) ?? [];
  list.push(d);
  dishesByRestaurant.set(d.restaurant_id, list);
}

export const CITIES = [...new Set(restaurants.map((r) => r.city))].sort();
export const CUISINES = [...new Set(restaurants.map((r) => r.cuisine))].sort();
export const ALLERGENS = [...new Set(dishes.flatMap((d) => d.allergens))].sort();

export function canonicalCity(city: string | undefined | null): string | null {
  if (!city) return null;
  const hit = CITIES.find((c) => c.toLowerCase() === city.trim().toLowerCase());
  return hit ?? null;
}

/** Default delivery address per city. Used when a user signs up without an explicit address. */
export const CITY_DEFAULTS: Record<string, { lat: number; lng: number; line: string }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, line: 'MG Road, Bengaluru 560001' },
  Mumbai: { lat: 19.076, lng: 72.8777, line: 'Bandra West, Mumbai 400050' },
  Delhi: { lat: 28.6139, lng: 77.209, line: 'Connaught Place, New Delhi 110001' },
  Hyderabad: { lat: 17.385, lng: 78.4867, line: 'Banjara Hills, Hyderabad 500034' },
  Pune: { lat: 18.5204, lng: 73.8567, line: 'Koregaon Park, Pune 411001' },
  Chennai: { lat: 13.0827, lng: 80.2707, line: 'T. Nagar, Chennai 600017' },
};

export function defaultAddress(city: string): Address {
  const c = CITY_DEFAULTS[city] ?? CITY_DEFAULTS['Bengaluru'];
  return { line: c.line, city, lat: c.lat, lng: c.lng };
}

const EARTH_RADIUS_KM = 6371;

export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Travel time in whole minutes from a restaurant to the user's address. */
export function travelMinutes(restaurant: GeoPoint, destination: GeoPoint): number {
  const km = haversineKm(restaurant, destination);
  return Math.max(1, Math.ceil((km / TRAVEL_SPEED_KMH) * 60));
}

/** Delivery ETA = prep time + travel time. */
export function deliveryEta(restaurant: GeoPoint, destination: GeoPoint, prepMinutes: number): number {
  return Math.round(prepMinutes + travelMinutes(restaurant, destination));
}
