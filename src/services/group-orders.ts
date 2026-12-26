import crypto from 'node:crypto';
import type { DbClient } from '../db/database.js';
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

async function hydrateGroupOrder(db: DbClient, row: GroupOrderRow): Promise<GroupOrderView> {
  const itemRows = await db.query<GroupOrderItemRow>(
    `SELECT participant_user_id, participant_name, dish_id, dish_name, quantity, unit_price
     FROM group_order_items
     WHERE group_order_id = $1
     ORDER BY participant_name ASC, dish_name ASC`,
    [row.id]
  );

  const items: GroupOrderItemView[] = itemRows.map((i) => ({
    participantUserId: i.participant_user_id,
    participantName: i.participant_name,
    dishId: i.dish_id,
    dishName: i.dish_name,
    quantity: Number(i.quantity),
    unitPrice: Number(i.unit_price),
    lineTotal: Number(i.unit_price) * Number(i.quantity)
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

export async function createGroupOrder(
  db: DbClient,
  hostUser: User,
  restaurantId: string
): Promise<GroupOrderView> {
  const rRow = await db.queryOne<{ id: string; name: string; is_open: number }>(
    'SELECT id, name, is_open FROM restaurants WHERE id = $1',
    [restaurantId.trim()]
  );
  if (!rRow) {
    throw new GuardrailError(404, 'RESTAURANT_NOT_FOUND', `Restaurant '${restaurantId}' not found.`);
  }
  if (Number(rRow.is_open) !== 1) {
    throw new GuardrailError(
      409,
      'RESTAURANT_CLOSED',
      `Cannot start a group order: "${rRow.name}" is currently closed.`
    );
  }

  const id = `go_${crypto.randomBytes(6).toString('hex')}`;
  const inviteCode = `grp_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();

  await db.execute(
    `INSERT INTO group_orders (id, invite_code, host_user_id, restaurant_id, restaurant_name, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'OPEN', $6, $7)`,
    [id, inviteCode, hostUser.id, rRow.id, rRow.name, now, now]
  );

  const row = await db.queryOne<GroupOrderRow>('SELECT * FROM group_orders WHERE id = $1', [id]);
  if (!row) {
    throw new GuardrailError(500, 'GROUP_ORDER_CREATE_FAILED', 'Failed to load created group order.');
  }
  return hydrateGroupOrder(db, row);
}

export async function getGroupOrderByInvite(
  db: DbClient,
  inviteCode: string
): Promise<GroupOrderView> {
  const row = await db.queryOne<GroupOrderRow>(
    'SELECT * FROM group_orders WHERE invite_code = $1',
    [inviteCode.trim()]
  );
  if (!row) {
    throw new GuardrailError(404, 'GROUP_ORDER_NOT_FOUND', `Group order '${inviteCode}' not found.`);
  }
  return hydrateGroupOrder(db, row);
}

export async function listUserGroupOrders(
  db: DbClient,
  userId: string
): Promise<GroupOrderView[]> {
  const rows = await db.query<GroupOrderRow>(
    `SELECT DISTINCT g.*
     FROM group_orders g
     LEFT JOIN group_order_items i ON i.group_order_id = g.id
     WHERE g.host_user_id = $1 OR i.participant_user_id = $2
     ORDER BY g.created_at DESC
     LIMIT 10`,
    [userId, userId]
  );
  return Promise.all(rows.map((row) => hydrateGroupOrder(db, row)));
}

export async function addGroupOrderItem(
  db: DbClient,
  participantUser: User,
  inviteCode: string,
  dishId: string,
  quantity: number
): Promise<GroupOrderView> {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > 20) {
    throw new GuardrailError(400, 'INVALID_QUANTITY', 'Quantity must be an integer between 0 and 20.');
  }

  return db.withTransaction(async (tx) => {
    const groupRow = await tx.queryOne<GroupOrderRow>(
      'SELECT * FROM group_orders WHERE invite_code = $1 FOR UPDATE',
      [inviteCode.trim()]
    );
    if (!groupRow) {
      throw new GuardrailError(404, 'GROUP_ORDER_NOT_FOUND', `Group order '${inviteCode}' not found.`);
    }
    if (groupRow.status !== 'OPEN') {
      throw new GuardrailError(409, 'GROUP_ORDER_CLOSED', 'This group order is already closed.');
    }

    if (quantity === 0) {
      await tx.execute(
        'DELETE FROM group_order_items WHERE group_order_id = $1 AND participant_user_id = $2 AND dish_id = $3',
        [groupRow.id, participantUser.id, dishId.trim()]
      );
      return hydrateGroupOrder(tx, groupRow);
    }

    const dish = await tx.queryOne<{
      id: string;
      restaurant_id: string;
      name: string;
      veg_type: VegType;
      jain_friendly: number;
      allergens_json: string;
      price: number;
      restaurant_name: string;
      is_open: number;
    }>(
      `SELECT d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.allergens_json, d.price,
              r.name AS restaurant_name, r.is_open
       FROM dishes d
       JOIN restaurants r ON r.id = d.restaurant_id
       WHERE d.id = $1`,
      [dishId.trim()]
    );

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
      restaurantIsOpen: Number(dish.is_open) === 1,
      dishName: dish.name,
      dishVegType: dish.veg_type,
      dishJainFriendly: Number(dish.jain_friendly) === 1,
      dishAllergens: JSON.parse(dish.allergens_json) as string[]
    });

    const now = new Date().toISOString();
    await tx.execute(
      `INSERT INTO group_order_items (
         group_order_id, participant_user_id, participant_name, dish_id, dish_name, quantity, unit_price, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT(group_order_id, participant_user_id, dish_id) DO UPDATE SET
         quantity = excluded.quantity,
         updated_at = excluded.updated_at`,
      [
        groupRow.id,
        participantUser.id,
        participantUser.name,
        dish.id,
        dish.name,
        quantity,
        Number(dish.price),
        now
      ]
    );

    await tx.execute('UPDATE group_orders SET updated_at = $1 WHERE id = $2', [now, groupRow.id]);
    const refreshed = await tx.queryOne<GroupOrderRow>('SELECT * FROM group_orders WHERE id = $1', [
      groupRow.id
    ]);
    return hydrateGroupOrder(tx, refreshed ?? groupRow);
  });
}

export async function closeGroupOrder(
  db: DbClient,
  actorUser: User,
  inviteCode: string
): Promise<GroupOrderView> {
  const row = await db.queryOne<GroupOrderRow>(
    'SELECT * FROM group_orders WHERE invite_code = $1',
    [inviteCode.trim()]
  );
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
  await db.execute(
    "UPDATE group_orders SET status = 'CLOSED', updated_at = $1 WHERE id = $2",
    [now, row.id]
  );
  const refreshed = await db.queryOne<GroupOrderRow>('SELECT * FROM group_orders WHERE id = $1', [
    row.id
  ]);
  return hydrateGroupOrder(db, refreshed ?? { ...row, status: 'CLOSED', updated_at: now });
}
