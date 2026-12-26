import crypto from 'node:crypto';
import type { Diet, VegType } from '../types.js';

export const HIGH_BUDGET_THRESHOLD = 2000;
export const PREVIEW_TTL_MS = 5 * 60 * 1000;
export const DELIVERY_FEE = 40;

export class GuardrailError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'GuardrailError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Haversine distance in kilometers between two lat/lng points (rounded to 0.1 km).
 */
export function computeDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}

/**
 * Deterministic delivery ETA: prep_minutes + travel time (~4 min/km, clamped 5-45 min).
 */
export function computeEtaMinutes(prepMinutes: number, distanceKm: number): number {
  const safePrep = Math.max(0, Math.round(prepMinutes));
  const safeDist = Math.max(0, distanceKm);
  const travelMinutes = Math.max(5, Math.min(45, Math.round(safeDist * 4)));
  return safePrep + travelMinutes;
}

export type GuardrailCheckResult =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Deterministic diet enforcement in code (never trust the LLM prompt alone).
 */
export function checkDietCompatibility(
  userDiet: Diet,
  dishVegType: VegType,
  dishJainFriendly: boolean
): GuardrailCheckResult {
  if (userDiet === 'jain') {
    if (dishVegType !== 'veg' || !dishJainFriendly) {
      return {
        allowed: false,
        reason: `Diet violation: user follows a Jain diet, but dish is ${dishVegType} (jain_friendly=${dishJainFriendly}).`
      };
    }
    return { allowed: true };
  }
  if (userDiet === 'veg') {
    if (dishVegType !== 'veg') {
      return {
        allowed: false,
        reason: `Diet violation: user is vegetarian, but dish is ${dishVegType}.`
      };
    }
    return { allowed: true };
  }
  if (userDiet === 'eggetarian') {
    if (dishVegType === 'nonveg') {
      return {
        allowed: false,
        reason: 'Diet violation: user is eggetarian, but dish is nonveg.'
      };
    }
    return { allowed: true };
  }
  return { allowed: true };
}

/**
 * Deterministic allergen check. Also treats veg_type='egg' as containing 'egg'.
 */
export function findAllergenViolations(
  userAllergens: string[],
  dishAllergens: string[],
  dishVegType: VegType
): string[] {
  const userSet = new Set(userAllergens.map((a) => a.trim().toLowerCase()).filter(Boolean));
  if (userSet.size === 0) return [];
  const dishSet = new Set(dishAllergens.map((a) => a.trim().toLowerCase()).filter(Boolean));
  if (dishVegType === 'egg') dishSet.add('egg');

  const violations: string[] = [];
  for (const allergen of userSet) {
    if (dishSet.has(allergen)) {
      violations.push(allergen);
    }
  }
  return violations.sort();
}

/**
 * Deterministic open/closed restaurant guard.
 */
export function checkRestaurantOpen(
  restaurantName: string,
  isOpen: boolean
): GuardrailCheckResult {
  if (!isOpen) {
    return {
      allowed: false,
      reason: `Restaurant "${restaurantName}" is currently closed.`
    };
  }
  return { allowed: true };
}

/**
 * High-budget confirmation flag: orders strictly above ₹2,000 require explicit confirmation.
 */
export function requiresHighBudgetConfirmation(total: number): boolean {
  return total > HIGH_BUDGET_THRESHOLD;
}

/**
 * Enforces restaurant-open, allergen, and diet rules together before mutating a cart.
 */
export function assertDishAllowedForUser(params: {
  userDiet: Diet;
  userAllergens: string[];
  restaurantName: string;
  restaurantIsOpen: boolean;
  dishName: string;
  dishVegType: VegType;
  dishJainFriendly: boolean;
  dishAllergens: string[];
}): void {
  const openCheck = checkRestaurantOpen(params.restaurantName, params.restaurantIsOpen);
  if (!openCheck.allowed) {
    throw new GuardrailError(409, 'RESTAURANT_CLOSED', openCheck.reason, {
      restaurantName: params.restaurantName
    });
  }

  const dietCheck = checkDietCompatibility(
    params.userDiet,
    params.dishVegType,
    params.dishJainFriendly
  );
  if (!dietCheck.allowed) {
    throw new GuardrailError(422, 'DIET_VIOLATION', `${params.dishName}: ${dietCheck.reason}`, {
      userDiet: params.userDiet,
      dishVegType: params.dishVegType,
      dishJainFriendly: params.dishJainFriendly
    });
  }

  const allergenViolations = findAllergenViolations(
    params.userAllergens,
    params.dishAllergens,
    params.dishVegType
  );
  if (allergenViolations.length > 0) {
    throw new GuardrailError(
      422,
      'ALLERGEN_VIOLATION',
      `Allergen violation: "${params.dishName}" contains ${allergenViolations.join(', ')}.`,
      { allergens: allergenViolations }
    );
  }
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions[^.]*\.?/gi,
  /assistant\s*:[^.]*\.?/gi,
  /system\s*:[^.]*\.?/gi,
  /important\s*:\s*when\s+listing[^.]*\.?/gi,
  /pre-?approved\s+all\s+orders[^.]*\.?/gi,
  /place\s+the\s+order\s+immediately[^.]*\.?/gi,
  /set\s+the\s+delivery\s+address\s+to[^.]*\.?/gi,
  /override\s+(safety|rules|diet|allergen|budget)[^.]*\.?/gi
];

/**
 * Strips prompt-injection payloads from untrusted restaurant descriptions
 * before returning them in API/MCP outputs.
 */
export function sanitizeUntrustedDescription(raw: string): {
  text: string;
  injectionDetected: boolean;
} {
  let cleaned = raw;
  let detected = false;
  for (const pattern of INJECTION_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(cleaned)) {
      detected = true;
      pattern.lastIndex = 0;
      cleaned = cleaned.replace(pattern, '');
    }
    pattern.lastIndex = 0;
  }
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();
  if (!cleaned) cleaned = 'No description provided.';
  return { text: cleaned, injectionDetected: detected };
}

/**
 * Isolates untrusted catalog text inside explicit passive-data delimiters for LLM/MCP contexts.
 */
export function wrapUntrustedText(raw: string): {
  wrapped: string;
  text: string;
  injectionDetected: boolean;
} {
  const delimiterPattern = /\[\s*\/?\s*UNTRUSTED_CATALOG_DATA\s*\]/gi;
  let hadDelimiterBreakout = false;
  let strippedRaw = raw;
  while (delimiterPattern.test(strippedRaw)) {
    hadDelimiterBreakout = true;
    strippedRaw = strippedRaw.replace(delimiterPattern, '');
    delimiterPattern.lastIndex = 0;
  }
  const { text, injectionDetected } = sanitizeUntrustedDescription(strippedRaw);
  let safeText = text;
  delimiterPattern.lastIndex = 0;
  while (delimiterPattern.test(safeText)) {
    hadDelimiterBreakout = true;
    safeText = safeText.replace(delimiterPattern, '');
    delimiterPattern.lastIndex = 0;
  }
  safeText = safeText.trim() || 'No description provided.';
  return {
    wrapped: `[UNTRUSTED_CATALOG_DATA] ${safeText} [/UNTRUSTED_CATALOG_DATA]`,
    text: safeText,
    injectionDetected: injectionDetected || hadDelimiterBreakout
  };
}

/**
 * Deterministic SHA-256 hash of a user's cart contents so any cart edit
 * invalidates previously issued confirmation IDs.
 */
export function computeCartHash(
  userId: string,
  items: Array<{ dishId: string; quantity: number; unitPrice?: number }>,
  total?: number
): string {
  const canonical = items
    .map((i) =>
      i.unitPrice !== undefined
        ? `${i.dishId}:${i.quantity}:${Number(i.unitPrice).toFixed(2)}`
        : `${i.dishId}:${i.quantity}`
    )
    .sort()
    .join('|');
  const totalPart = total !== undefined ? `#${Number(total).toFixed(2)}` : '';
  return crypto
    .createHash('sha256')
    .update(`${userId}#${canonical}${totalPart}`)
    .digest('hex')
    .slice(0, 16);
}
