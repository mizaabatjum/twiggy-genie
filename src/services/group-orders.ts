import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { User, VegType } from '../types.js';
import {
  DELIVERY_FEE,
  GuardrailError,
  assertDishAllowedForUser,
  requiresHighBudgetConfirmation
} from './guardrails.js';

export interface GroupOrderItemView {
  participantUserId: string;
  participantName: string;
  dishId: string;
  dishName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface GroupOrderView {
  id: string;
  inviteCode: string;
  hostUserId: string;
  restaurantId: string;
  restaurantName: string;
  status: 'OPEN' | 'CLOSED';
  items: GroupOrderItemView[];
  itemCount: number;
  subtotal: number;
  deliveryFee: number;
  total: number;
  requiresHighBudgetConfirm: boolean;
  createdAt: string;
  updatedAt: string;
}

interface GroupOrderRow {
  id: string;
  invite_code: string;
  host_user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: 'OPEN' | 'CLOSED';
  created_at: string;
  updated_at: string;
}

interface GroupOrderItemRow {
  participant_user_id: string;
  participant_name: string;
  dish_id: string;
  dish_name: string;
  quantity: number;
  unit_price: number;
}

function hydrateGroupOrder(db: DatabaseSync, row: GroupOrderRow): GroupOrderView {
  const itemRows = db
    .prepare(
      `SELECT participant_user_id, participant_name, dish_id, dish_name, quantity, unit_price
       FROM group_order_items
       WHERE group_order_id = ?
       ORDER BY participant_name ASC, dish_name ASC`
    )
    .all(row.id) as unknown as GroupOrderItemRow[];

  const items: GroupOrderItemView[] = itemRows.map((i) => ({
    participantUserId: i.participant_user_id,
    participantName: i.participant_name,
    dishId: i.dish_id,
    dishName: i.dish_name,
    quantity: i.quantity,
    unitPrice: i.unit_price,
    lineTotal: i.unit_price * i.quantity
  }));

  const subtotal = items.reduce((sum, i) => sum + i.lineTotal, 0);
  const deliveryFee = items.length > 0 ? DELIVERY_FEE : 0;
  const total = subtotal + deliveryFee;

  return {
    id: row.id,
    inviteCode: row.invite_code,
    hostUserId: row.host_user_id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    status: row.status,
    items,
    itemCount: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal,
    deliveryFee,
    total,
    requiresHighBudgetConfirm: requiresHighBudgetConfirmation(total),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function createGroupOrder(
  db: DatabaseSync,
  hostUser: User,
  restaurantId: string
): GroupOrderView {
  const rRow = db
    .prepare('SELECT id, name, is_open FROM restaurants WHERE id = ?')
    .get(restaurantId.trim()) as { id: string; name: string; is_open: number } | undefined;
  if (!rRow) {
    throw new GuardrailError(404, 'RESTAURANT_NOT_FOUND', `Restaurant '${restaurantId}' not found.`);
  }
  if (rRow.is_open !== 1) {
    throw new GuardrailError(
      409,
      'RESTAURANT_CLOSED',
      `Cannot start a group order: "${rRow.name}" is currently closed.`
    );
  }

  const id = `go_${crypto.randomBytes(6).toString('hex')}`;
  const inviteCode = `grp_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO group_orders (id, invite_code, host_user_id, restaurant_id, restaurant_name, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?)`
  ).run(id, inviteCode, hostUser.id, rRow.id, rRow.name, now, now);

  const row = db
    .prepare('SELECT * FROM group_orders WHERE id = ?')
    .get(id) as unknown as GroupOrderRow;
  return hydrateGroupOrder(db, row);
}

export function getGroupOrderByInvite(db: DatabaseSync, inviteCode: string): GroupOrderView {
  const row = db
    .prepare('SELECT * FROM group_orders WHERE invite_code = ?')
    .get(inviteCode.trim()) as GroupOrderRow | undefined;
  if (!row) {
    throw new GuardrailError(404, 'GROUP_ORDER_NOT_FOUND', `Group order '${inviteCode}' not found.`);
  }
  return hydrateGroupOrder(db, row);
}

export function listUserGroupOrders(db: DatabaseSync, userId: string): GroupOrderView[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT g.*
       FROM group_orders g
       LEFT JOIN group_order_items i ON i.group_order_id = g.id
       WHERE g.host_user_id = ? OR i.participant_user_id = ?
       ORDER BY g.created_at DESC
       LIMIT 10`
    )
    .all(userId, userId) as unknown as GroupOrderRow[];
  return rows.map((row) => hydrateGroupOrder(db, row));
}

export function addGroupOrderItem(
  db: DatabaseSync,
  participantUser: User,
  inviteCode: string,
  dishId: string,
  quantity: number
): GroupOrderView {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 20) {
    throw new GuardrailError(400, 'INVALID_QUANTITY', 'Quantity must be an integer between 0 and 20.');
  }

  const groupRow = db
    .prepare('SELECT * FROM group_orders WHERE invite_code = ?')
    .get(inviteCode.trim()) as GroupOrderRow | undefined;
  if (!groupRow) {
    throw new GuardrailError(404, 'GROUP_ORDER_NOT_FOUND', `Group order '${inviteCode}' not found.`);
  }
  if (groupRow.status !== 'OPEN') {
    throw new GuardrailError(409, 'GROUP_ORDER_CLOSED', 'This group order is already closed.');
  }

  if (quantity === 0) {
    db.prepare(
      'DELETE FROM group_order_items WHERE group_order_id = ? AND participant_user_id = ? AND dish_id = ?'
    ).run(groupRow.id, participantUser.id, dishId.trim());
    return hydrateGroupOrder(db, groupRow);
  }

  const dish = db
    .prepare(
      `SELECT d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.allergens_json, d.price,
              r.name AS restaurant_name, r.is_open
       FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE d.id = ?`
    )
    .get(dishId.trim()) as
    | {
        id: string;
        restaurant_id: string;
        name: string;
        veg_type: VegType;
        jain_friendly: number;
        allergens_json: string;
        price: number;
        restaurant_name: string;
        is_open: number;
      }
    | undefined;

  if (!dish) {
    throw new GuardrailError(404, 'DISH_NOT_FOUND', `Dish '${dishId}' not found.`);
  }
  if (dish.restaurant_id !== groupRow.restaurant_id) {
    throw new GuardrailError(
      409,
      'DIFFERENT_RESTAURANT',
      `Group order is locked to ${groupRow.restaurant_name} (${groupRow.restaurant_id}).`
    );
  }

  assertDishAllowedForUser({
    userDiet: participantUser.diet,
    userAllergens: participantUser.allergens,
    restaurantName: dish.restaurant_name,
    restaurantIsOpen: dish.is_open === 1,
    dishName: dish.name,
    dishVegType: dish.veg_type,
    dishJainFriendly: dish.jain_friendly === 1,
    dishAllergens: JSON.parse(dish.allergens_json) as string[]
  });

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO group_order_items (
       group_order_id, participant_user_id, participant_name, dish_id, dish_name, quantity, unit_price, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(group_order_id, participant_user_id, dish_id) DO UPDATE SET
       quantity = excluded.quantity,
       updated_at = excluded.updated_at`
  ).run(
    groupRow.id,
    participantUser.id,
    participantUser.name,
    dish.id,
    dish.name,
    quantity,
    dish.price,
    now
  );

  db.prepare('UPDATE group_orders SET updated_at = ? WHERE id = ?').run(now, groupRow.id);
  const refreshed = db
    .prepare('SELECT * FROM group_orders WHERE id = ?')
    .get(groupRow.id) as unknown as GroupOrderRow;
  return hydrateGroupOrder(db, refreshed);
}

export function closeGroupOrder(
  db: DatabaseSync,
  actorUser: User,
  inviteCode: string
): GroupOrderView {
  const row = db
    .prepare('SELECT * FROM group_orders WHERE invite_code = ?')
    .get(inviteCode.trim()) as GroupOrderRow | undefined;
  if (!row) {
    throw new GuardrailError(404, 'GROUP_ORDER_NOT_FOUND', `Group order '${inviteCode}' not found.`);
  }
  if (row.host_user_id !== actorUser.id) {
    throw new GuardrailError(
      403,
      'HOST_ONLY',
      'Only the host who created this group order can close it.'
    );
  }
  const now = new Date().toISOString();
  db.prepare("UPDATE group_orders SET status = 'CLOSED', updated_at = ? WHERE id = ?").run(
    now,
    row.id
  );
  const refreshed = db
    .prepare('SELECT * FROM group_orders WHERE id = ?')
    .get(row.id) as unknown as GroupOrderRow;
  return hydrateGroupOrder(db, refreshed);
}
