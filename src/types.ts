export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';
export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

export const ORDER_LIFECYCLE: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED'
];

export const CITY_CENTERS: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Pune: { lat: 18.5204, lng: 73.8567 }
};

export interface User {
  id: string;
  email: string;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
  isEval: boolean;
  createdAt: string;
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
  openHours: string;
  isOpen: boolean;
  priceBand: number;
}

export interface Dish {
  id: string;
  restaurantId: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  price: number;
  prepMinutes: number;
  rating: number;
}

export interface CartItemView {
  dishId: string;
  restaurantId: string;
  restaurantName: string;
  dishName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  prepMinutes: number;
}

export interface CartSummary {
  userId: string;
  restaurantId: string | null;
  restaurantName: string | null;
  items: CartItemView[];
  itemCount: number;
  subtotal: number;
  deliveryFee: number;
  total: number;
  etaMinutes: number | null;
  requiresHighBudgetConfirm: boolean;
}

export interface OrderPreview {
  confirmationId: string;
  userId: string;
  cartHash: string;
  total: number;
  requiresHighBudgetConfirm: boolean;
  expiresAt: string;
  cart: CartSummary;
}

export interface OrderRecord {
  id: string;
  userId: string;
  restaurantId: string;
  restaurantName: string;
  items: CartItemView[];
  subtotal: number;
  deliveryFee: number;
  total: number;
  status: OrderStatus;
  etaMinutes: number;
  deliveryAddress: string;
  createdAt: string;
  updatedAt: string;
}

export interface ToolTraceEvent {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  resultPreview: string;
  isError: boolean;
  durationMs: number;
}
