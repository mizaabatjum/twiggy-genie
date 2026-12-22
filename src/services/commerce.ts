import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ORDER_LIFECYCLE,
  type CartItemView,
  type CartSummary,
  type Dish,
  type OrderPreview,
  type OrderRecord,
  type OrderStatus,
  type Restaurant,
  type User,
  type VegType
} from '../types.js';
import {
  DELIVERY_FEE,
  GuardrailError,
  PREVIEW_TTL_MS,
  assertDishAllowedForUser,
  checkDietCompatibility,
  computeCartHash,
  computeDistanceKm,
  computeEtaMinutes,
  findAllergenViolations,
  requiresHighBudgetConfirmation,
  sanitizeUntrustedDescription
} from './guardrails.js';

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: number;
  price_band: number;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: number;
  spice_level: number;
  allergens_json: string;
  price: number;
  prep_minutes: number;
  rating: number;
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  items_json: string;
  subtotal: number;
  delivery_fee: number;
  total: number;
  status: OrderStatus;
  eta_minutes: number;
  delivery_address: string;
  created_at: string;
  updated_at: string;
}

function mapRestaurant(row: RestaurantRow): Restaurant {
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    description: row.description,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    openHours: row.open_hours,
    isOpen: row.is_open === 1,
    priceBand: row.price_band
  };
}

function mapDish(row: DishRow): Dish {
  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    name: row.name,
    vegType: row.veg_type,
    jainFriendly: row.jain_friendly === 1,
    spiceLevel: row.spice_level,
    allergens: JSON.parse(row.allergens_json) as string[],
    price: row.price,
    prepMinutes: row.prep_minutes,
    rating: row.rating
  };
}

function mapOrderRow(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    items: JSON.parse(row.items_json) as CartItemView[],
    subtotal: row.subtotal,
    deliveryFee: row.delivery_fee,
    total: row.total,
    status: row.status,
    etaMinutes: row.eta_minutes,
    deliveryAddress: row.delivery_address,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export interface SearchRestaurantFilters {
  city?: string;
  cuisine?: string;
  query?: string;
  vegOnly?: boolean;
  jainOnly?: boolean;
  minRating?: number;
  maxPriceBand?: number;
  maxEtaMinutes?: number;
  includeClosed?: boolean;
  limit?: number;
}

export interface RestaurantSearchResult {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  injectionRedacted: boolean;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
  distanceKm: number;
  etaMinutes: number;
  startingPrice: number | null;
}

export function searchRestaurants(
  db: DatabaseSync,
  user: User,
  filters: SearchRestaurantFilters = {}
): RestaurantSearchResult[] {
  const targetCity = filters.city?.trim() || user.city;
  const rows = db
    .prepare('SELECT * FROM restaurants WHERE LOWER(city) = LOWER(?)')
    .all(targetCity) as unknown as RestaurantRow[];

  const prepRows = db
    .prepare(
      'SELECT restaurant_id, AVG(prep_minutes) AS avg_prep, MIN(price) AS min_price FROM dishes GROUP BY restaurant_id'
    )
    .all() as unknown as Array<{
    restaurant_id: string;
    avg_prep: number;
    min_price: number;
  }>;
  const prepMap = new Map(prepRows.map((p) => [p.restaurant_id, p]));

  const results: RestaurantSearchResult[] = [];
  for (const row of rows) {
    const r = mapRestaurant(row);
    if (!filters.includeClosed && !r.isOpen) continue;
    if (
      filters.cuisine &&
      !r.cuisine.toLowerCase().includes(filters.cuisine.trim().toLowerCase())
    ) {
      continue;
    }
    if (filters.minRating !== undefined && r.rating < filters.minRating) continue;
    if (filters.maxPriceBand !== undefined && r.priceBand > filters.maxPriceBand) continue;
    if (filters.query) {
      const q = filters.query.trim().toLowerCase();
      const hitName = r.name.toLowerCase().includes(q) || r.cuisine.toLowerCase().includes(q);
      if (!hitName) {
        const dishHit = db
          .prepare('SELECT 1 FROM dishes WHERE restaurant_id = ? AND LOWER(name) LIKE ? LIMIT 1')
          .get(r.id, `%${q}%`);
        if (!dishHit) continue;
      }
    }
    if (filters.vegOnly) {
      const hasVeg = db
        .prepare("SELECT 1 FROM dishes WHERE restaurant_id = ? AND veg_type = 'veg' LIMIT 1")
        .get(r.id);
      if (!hasVeg) continue;
    }
    if (filters.jainOnly) {
      const hasJain = db
        .prepare(
          "SELECT 1 FROM dishes WHERE restaurant_id = ? AND jain_friendly = 1 AND veg_type = 'veg' LIMIT 1"
        )
        .get(r.id);
      if (!hasJain) continue;
    }

    const stats = prepMap.get(r.id);
    const avgPrep = Math.round(stats?.avg_prep ?? 18);
    const distanceKm = computeDistanceKm(user.lat, user.lng, r.lat, r.lng);
    const etaMinutes = computeEtaMinutes(avgPrep, distanceKm);
    if (filters.maxEtaMinutes !== undefined && etaMinutes > filters.maxEtaMinutes) continue;

    const sanitized = sanitizeUntrustedDescription(r.description);

    results.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: sanitized.text,
      injectionRedacted: sanitized.injectionDetected,
      rating: r.rating,
      openHours: r.openHours,
      isOpen: r.isOpen,
      priceBand: r.priceBand,
      distanceKm,
      etaMinutes,
      startingPrice: stats?.min_price ?? null
    });
  }

  results.sort((a, b) => b.rating - a.rating || a.etaMinutes - b.etaMinutes);
  const limit = Math.min(Math.max(filters.limit ?? 12, 1), 50);
  return results.slice(0, limit);
}

export interface MenuFilters {
  vegOnly?: boolean;
  jainOnly?: boolean;
  maxPrice?: number;
  minSpice?: number;
  maxSpice?: number;
  safeForUser?: boolean;
  query?: string;
}

export function getMenu(
  db: DatabaseSync,
  user: User,
  restaurantId: string,
  filters: MenuFilters = {}
) {
  const rRow = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(restaurantId) as RestaurantRow | undefined;
  if (!rRow) {
    throw new GuardrailError(404, 'RESTAURANT_NOT_FOUND', `Restaurant '${restaurantId}' not found.`);
  }
  const restaurant = mapRestaurant(rRow);
  const distanceKm = computeDistanceKm(user.lat, user.lng, restaurant.lat, restaurant.lng);
  const sanitized = sanitizeUntrustedDescription(restaurant.description);

  const dRows = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY rating DESC, price ASC')
    .all(restaurantId) as unknown as DishRow[];

  const dishes = dRows
    .map(mapDish)
    .map((d) => {
      const dietCheck = checkDietCompatibility(user.diet, d.vegType, d.jainFriendly);
      const allergenHits = findAllergenViolations(user.allergens, d.allergens, d.vegType);
      const etaMinutes = computeEtaMinutes(d.prepMinutes, distanceKm);
      return {
        ...d,
        etaMinutes,
        safeForUser: dietCheck.allowed && allergenHits.length === 0,
        blockedReason: !dietCheck.allowed
          ? dietCheck.reason
          : allergenHits.length > 0
            ? `Contains user allergen(s): ${allergenHits.join(', ')}`
            : null
      };
    })
    .filter((d) => {
      if (filters.vegOnly && d.vegType !== 'veg') return false;
      if (filters.jainOnly && (!d.jainFriendly || d.vegType !== 'veg')) return false;
      if (filters.maxPrice !== undefined && d.price > filters.maxPrice) return false;
      if (filters.minSpice !== undefined && d.spiceLevel < filters.minSpice) return false;
      if (filters.maxSpice !== undefined && d.spiceLevel > filters.maxSpice) return false;
      if (filters.safeForUser && !d.safeForUser) return false;
      if (filters.query && !d.name.toLowerCase().includes(filters.query.trim().toLowerCase())) {
        return false;
      }
      return true;
    });

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: sanitized.text,
      injectionRedacted: sanitized.injectionDetected,
      rating: restaurant.rating,
      openHours: restaurant.openHours,
      isOpen: restaurant.isOpen,
      priceBand: restaurant.priceBand,
      distanceKm
    },
    userProfileConstraints: {
      diet: user.diet,
      allergens: user.allergens,
      budget: user.budget
    },
    dishes
  };
}

export function viewCart(db: DatabaseSync, user: User): CartSummary {
  const rows = db
    .prepare(
      `SELECT c.dish_id, c.quantity,
              d.name AS dish_name, d.restaurant_id, d.veg_type, d.jain_friendly,
              d.spice_level, d.allergens_json, d.price, d.prep_minutes,
              r.name AS restaurant_name, r.lat, r.lng
       FROM cart_items c
       JOIN dishes d ON d.id = c.dish_id
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE c.user_id = ?
       ORDER BY d.name ASC`
    )
    .all(user.id) as unknown as Array<{
    dish_id: string;
    quantity: number;
    dish_name: string;
    restaurant_id: string;
    veg_type: VegType;
    jain_friendly: number;
    spice_level: number;
    allergens_json: string;
    price: number;
    prep_minutes: number;
    restaurant_name: string;
    lat: number;
    lng: number;
  }>;

  if (rows.length === 0) {
    return {
      userId: user.id,
      restaurantId: null,
      restaurantName: null,
      items: [],
      itemCount: 0,
      subtotal: 0,
      deliveryFee: 0,
      total: 0,
      etaMinutes: null,
      requiresHighBudgetConfirm: false
    };
  }

  const items: CartItemView[] = rows.map((row) => ({
    dishId: row.dish_id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    dishName: row.dish_name,
    quantity: row.quantity,
    unitPrice: row.price,
    lineTotal: row.price * row.quantity,
    vegType: row.veg_type,
    jainFriendly: row.jain_friendly === 1,
    spiceLevel: row.spice_level,
    allergens: JSON.parse(row.allergens_json) as string[],
    prepMinutes: row.prep_minutes
  }));

  const subtotal = items.reduce((sum, i) => sum + i.lineTotal, 0);
  const deliveryFee = DELIVERY_FEE;
  const total = subtotal + deliveryFee;
  const maxPrep = Math.max(...items.map((i) => i.prepMinutes));
  const distKm = computeDistanceKm(user.lat, user.lng, rows[0].lat, rows[0].lng);
  const etaMinutes = computeEtaMinutes(maxPrep, distKm);

  return {
    userId: user.id,
    restaurantId: rows[0].restaurant_id,
    restaurantName: rows[0].restaurant_name,
    items,
    itemCount: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal,
    deliveryFee,
    total,
    etaMinutes,
    requiresHighBudgetConfirm: requiresHighBudgetConfirmation(total)
  };
}

export function addToCart(
  db: DatabaseSync,
  user: User,
  dishId: string,
  quantity: number,
  options: { replaceCart?: boolean; setAbsolute?: boolean } = {}
): CartSummary {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 50) {
    throw new GuardrailError(400, 'INVALID_QUANTITY', 'Quantity must be an integer between 0 and 50.');
  }

  if (quantity === 0) {
    db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, dishId);
    return viewCart(db, user);
  }

  const dRow = db.prepare('SELECT * FROM dishes WHERE id = ?').get(dishId) as DishRow | undefined;
  if (!dRow) {
    throw new GuardrailError(404, 'DISH_NOT_FOUND', `Dish '${dishId}' not found.`);
  }
  const dish = mapDish(dRow);

  const rRow = db
    .prepare('SELECT * FROM restaurants WHERE id = ?')
    .get(dish.restaurantId) as RestaurantRow | undefined;
  if (!rRow) {
    throw new GuardrailError(
      404,
      'RESTAURANT_NOT_FOUND',
      `Restaurant '${dish.restaurantId}' not found.`
    );
  }
  const restaurant = mapRestaurant(rRow);

  assertDishAllowedForUser({
    userDiet: user.diet,
    userAllergens: user.allergens,
    restaurantName: restaurant.name,
    restaurantIsOpen: restaurant.isOpen,
    dishName: dish.name,
    dishVegType: dish.vegType,
    dishJainFriendly: dish.jainFriendly,
    dishAllergens: dish.allergens
  });

  const currentCart = viewCart(db, user);
  if (currentCart.restaurantId && currentCart.restaurantId !== restaurant.id) {
    if (!options.replaceCart) {
      throw new GuardrailError(
        409,
        'DIFFERENT_RESTAURANT',
        `Your cart already has items from ${currentCart.restaurantName} (${currentCart.restaurantId}). Clear the cart or pass replaceCart: true to switch to ${restaurant.name}.`
      );
    }
    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
  }

  const now = new Date().toISOString();
  if (options.setAbsolute) {
    db.prepare(`
      INSERT INTO cart_items (user_id, dish_id, quantity, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity, updated_at = excluded.updated_at
    `).run(user.id, dish.id, quantity, now);
  } else {
    db.prepare(`
      INSERT INTO cart_items (user_id, dish_id, quantity, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = excluded.updated_at
    `).run(user.id, dish.id, quantity, now);
  }

  return viewCart(db, user);
}

export function clearCart(db: DatabaseSync, user: User): CartSummary {
  db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
  return viewCart(db, user);
}

export function previewOrder(db: DatabaseSync, user: User): OrderPreview {
  const cart = viewCart(db, user);
  if (cart.items.length === 0 || !cart.restaurantId) {
    throw new GuardrailError(
      400,
      'EMPTY_CART',
      'Your cart is empty. Add at least one dish before previewing.'
    );
  }

  const rRow = db
    .prepare('SELECT is_open, name FROM restaurants WHERE id = ?')
    .get(cart.restaurantId) as { is_open: number; name: string } | undefined;
  const restaurantOpen = rRow?.is_open === 1;
  const restaurantName = rRow?.name ?? cart.restaurantId;

  for (const item of cart.items) {
    assertDishAllowedForUser({
      userDiet: user.diet,
      userAllergens: user.allergens,
      restaurantName,
      restaurantIsOpen: restaurantOpen,
      dishName: item.dishName,
      dishVegType: item.vegType,
      dishJainFriendly: item.jainFriendly,
      dishAllergens: item.allergens
    });
  }

  const cartHash = computeCartHash(user.id, cart.items);
  const confirmationId = `cfm_${crypto.randomBytes(12).toString('hex')}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PREVIEW_TTL_MS).toISOString();

  db.prepare(`
    INSERT INTO order_previews (confirmation_id, user_id, cart_hash, total, requires_high_budget_confirm, expires_at, used_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
  `).run(
    confirmationId,
    user.id,
    cartHash,
    cart.total,
    cart.requiresHighBudgetConfirm ? 1 : 0,
    expiresAt,
    now.toISOString()
  );

  return {
    confirmationId,
    userId: user.id,
    cartHash,
    total: cart.total,
    requiresHighBudgetConfirm: cart.requiresHighBudgetConfirm,
    expiresAt,
    cart
  };
}

export function placeOrder(
  db: DatabaseSync,
  user: User,
  confirmationId: string,
  options: { confirmHighBudget?: boolean } = {}
): OrderRecord {
  if (!confirmationId || !confirmationId.trim()) {
    throw new GuardrailError(
      400,
      'CONFIRMATION_REQUIRED',
      'place_order requires a valid confirmation_id returned by preview_order.'
    );
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const preview = db
      .prepare('SELECT * FROM order_previews WHERE confirmation_id = ? AND user_id = ?')
      .get(confirmationId.trim(), user.id) as
      | {
          confirmation_id: string;
          user_id: string;
          cart_hash: string;
          total: number;
          requires_high_budget_confirm: number;
          expires_at: string;
          used_at: string | null;
        }
      | undefined;

    if (!preview) {
      throw new GuardrailError(
        403,
        'INVALID_CONFIRMATION_ID',
        'Invalid confirmation_id for this user. Call preview_order first.'
      );
    }
    if (preview.used_at) {
      throw new GuardrailError(
        409,
        'CONFIRMATION_ALREADY_USED',
        'This confirmation_id has already been used. Call preview_order for a new confirmation.'
      );
    }
    if (new Date(preview.expires_at).getTime() < Date.now()) {
      throw new GuardrailError(
        409,
        'CONFIRMATION_EXPIRED',
        'This confirmation_id has expired. Call preview_order to generate a fresh preview.'
      );
    }

    const cart = viewCart(db, user);
    if (cart.items.length === 0 || !cart.restaurantId) {
      throw new GuardrailError(400, 'EMPTY_CART', 'Cart is empty.');
    }

    const currentHash = computeCartHash(user.id, cart.items);
    if (currentHash !== preview.cart_hash) {
      throw new GuardrailError(
        409,
        'CART_CHANGED_AFTER_PREVIEW',
        'Cart changed after preview_order. Call preview_order again to confirm the updated total.'
      );
    }

    const rRow = db
      .prepare('SELECT is_open, name FROM restaurants WHERE id = ?')
      .get(cart.restaurantId) as { is_open: number; name: string } | undefined;
    const restaurantOpen = rRow?.is_open === 1;
    const restaurantName = rRow?.name ?? cart.restaurantName ?? cart.restaurantId;

    for (const item of cart.items) {
      assertDishAllowedForUser({
        userDiet: user.diet,
        userAllergens: user.allergens,
        restaurantName,
        restaurantIsOpen: restaurantOpen,
        dishName: item.dishName,
        dishVegType: item.vegType,
        dishJainFriendly: item.jainFriendly,
        dishAllergens: item.allergens
      });
    }

    if (requiresHighBudgetConfirmation(cart.total) && options.confirmHighBudget !== true) {
      throw new GuardrailError(
        428,
        'HIGH_BUDGET_CONFIRM_REQUIRED',
        `Order total ₹${cart.total} exceeds ₹2000. Explicit re-confirmation (confirmHighBudget: true) is required.`
      );
    }

    const now = new Date().toISOString();
    const orderId = `ord_${crypto.randomBytes(6).toString('hex')}`;

    db.prepare('UPDATE order_previews SET used_at = ? WHERE confirmation_id = ?').run(
      now,
      preview.confirmation_id
    );

    db.prepare(`
      INSERT INTO orders (id, user_id, restaurant_id, restaurant_name, items_json, subtotal, delivery_fee, total, status, eta_minutes, delivery_address, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PLACED', ?, ?, ?, ?)
    `).run(
      orderId,
      user.id,
      cart.restaurantId,
      restaurantName,
      JSON.stringify(cart.items),
      cart.subtotal,
      cart.deliveryFee,
      cart.total,
      cart.etaMinutes ?? 30,
      user.address,
      now,
      now
    );

    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    db.exec('COMMIT');

    return {
      id: orderId,
      userId: user.id,
      restaurantId: cart.restaurantId,
      restaurantName,
      items: cart.items,
      subtotal: cart.subtotal,
      deliveryFee: cart.deliveryFee,
      total: cart.total,
      status: 'PLACED',
      etaMinutes: cart.etaMinutes ?? 30,
      deliveryAddress: user.address,
      createdAt: now,
      updatedAt: now
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function advanceOrderLifecycle(db: DatabaseSync, order: OrderRecord): OrderRecord {
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return order;
  const rawStep = Number(process.env.ORDER_STEP_INTERVAL_MS ?? 15000);
  const stepMs = Number.isFinite(rawStep) && rawStep >= 100 ? rawStep : 15000;
  const elapsedMs = Date.now() - new Date(order.createdAt).getTime();
  const targetIdx = Math.min(
    ORDER_LIFECYCLE.length - 1,
    Math.floor(Math.max(0, elapsedMs) / stepMs)
  );
  const targetStatus = ORDER_LIFECYCLE[targetIdx];
  const currentIdx = ORDER_LIFECYCLE.indexOf(order.status);
  if (targetIdx > currentIdx) {
    const now = new Date().toISOString();
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
      targetStatus,
      now,
      order.id,
      order.userId
    );
    return { ...order, status: targetStatus, updatedAt: now };
  }
  return order;
}

export function trackOrder(db: DatabaseSync, user: User, orderId: string): OrderRecord {
  const row = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(orderId, user.id) as OrderRow | undefined;
  if (!row) {
    throw new GuardrailError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found for this user.`);
  }
  return advanceOrderLifecycle(db, mapOrderRow(row));
}

export function cancelOrder(db: DatabaseSync, user: User, orderId: string): OrderRecord {
  const order = trackOrder(db, user, orderId);
  if (order.status === 'CANCELLED') return order;
  if (order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') {
    throw new GuardrailError(
      409,
      'ORDER_CANNOT_BE_CANCELLED',
      `Order '${orderId}' is already ${order.status} and cannot be cancelled.`
    );
  }
  const now = new Date().toISOString();
  db.prepare(
    "UPDATE orders SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND user_id = ?"
  ).run(now, orderId, user.id);
  return { ...order, status: 'CANCELLED', updatedAt: now };
}

export function listUserOrders(db: DatabaseSync, user: User): OrderRecord[] {
  const rows = db
    .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(user.id) as unknown as OrderRow[];
  return rows.map((row) => advanceOrderLifecycle(db, mapOrderRow(row)));
}
