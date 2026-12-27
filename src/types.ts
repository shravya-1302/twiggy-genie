export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface Address extends GeoPoint {
  line: string;
  city: string;
}

export interface User {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  city: string;
  address: Address;
  diet: Diet;
  allergens: string[];
  budget: number;
  is_eval: boolean;
  created_at: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  city: string;
  address: Address;
  diet: Diet;
  allergens: string[];
  budget: number;
  created_at: string;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface CartItem {
  dish_id: string;
  qty: number;
}

export interface Cart {
  user_id: string;
  restaurant_id: string | null;
  items: CartItem[];
  updated_at: string;
}

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

export interface OrderItem {
  dish_id: string;
  name: string;
  price: number;
  qty: number;
  veg_type: string;
  spice_level: number;
  allergens: string[];
  line_total: number;
}

export interface TimelineEntry {
  status: OrderStatus;
  at: string;
}

export interface Order {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  items: OrderItem[];
  subtotal: number;
  delivery_fee: number;
  tax: number;
  total: number;
  status: OrderStatus;
  eta_minutes: number;
  address: Address;
  placed_at: string;
  updated_at: string;
  timeline: TimelineEntry[];
  confirmation_id: string;
  cancel_reason?: string;
}

export interface Confirmation {
  id: string;
  user_id: string;
  cart_hash: string;
  restaurant_id: string;
  total: number;
  created_at: string;
  expires_at: string;
  used: boolean;
  order_id?: string;
}

export interface DB {
  users: User[];
  carts: Cart[];
  orders: Order[];
  confirmations: Confirmation[];
  counters: { user: number; order: number };
}
