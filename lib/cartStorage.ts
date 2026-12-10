// #107 — client-scoped sessionStorage keys for the in-progress cart.
//
// Two keys per client — written continuously by CatalogView, pruned
// line-by-line by the review page (#112):
//   cart-quantities:<clientId> → Record<lineId, qty>  (durable source of truth;
//     re-derived against the live catalog on restore, so stale unitPrice/minQty
//     from old cliff rules self-heal)
//   cart:<clientId>            → CartItem[] snapshot (the review page's
//     proven materialized-cart contract, kept fresh)
//
// Scoping by client id prevents a same-tab logout→login as a different
// client from inheriting the previous client's cart. The legacy unscoped
// 'cart' key is removed on catalog mount (migration) and on logout.

import type { CartItem } from './cart'
import { lineIdOf } from './variantResolver'

export const LEGACY_CART_KEY = 'cart'
export const QUANTITIES_PREFIX = 'cart-quantities:'
export const SNAPSHOT_PREFIX = 'cart:'

/** Minimal shape both sessionStorage and test fakes satisfy. */
export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** StorageLike plus the index access real Web Storage provides. */
export type IterableStorageLike = StorageLike & {
  length: number
  key(index: number): string | null
}

export function cartQuantitiesKey(clientId: string): string {
  return `${QUANTITIES_PREFIX}${clientId}`
}

export function cartSnapshotKey(clientId: string): string {
  return `${SNAPSHOT_PREFIX}${clientId}`
}

export function isCartKey(key: string): boolean {
  return (
    key === LEGACY_CART_KEY ||
    key.startsWith(QUANTITIES_PREFIX) ||
    key.startsWith(SNAPSHOT_PREFIX)
  )
}

/** Defensive parse: bad JSON / non-object / junk values → {} or dropped.
 *  Quantities <= 0 are treated as removed (they never make the cart anyway). */
export function parseStoredQuantities(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const out: Record<string, number> = {}
  for (const [lineId, qty] of Object.entries(parsed as Record<string, unknown>)) {
    if (!lineId) continue
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) continue
    out[lineId] = qty
  }
  return out
}

/** Shape-guard each row so a corrupt/foreign snapshot can't crash the review
 *  page's render/rates math; the server re-validates price+MOQ regardless. */
function isCartItem(value: unknown): value is CartItem {
  if (typeof value !== 'object' || value === null) return false
  const i = value as Record<string, unknown>
  return (
    typeof i.productId === 'string' && i.productId.length > 0 &&
    typeof i.productName === 'string' &&
    typeof i.unitPrice === 'number' && Number.isFinite(i.unitPrice) && i.unitPrice >= 0 &&
    typeof i.quantity === 'number' && Number.isFinite(i.quantity) && i.quantity > 0 &&
    typeof i.minQty === 'number' && Number.isFinite(i.minQty) &&
    typeof i.unit === 'string' &&
    (i.variantId === undefined || i.variantId === null || typeof i.variantId === 'string') &&
    (i.variantLabel === undefined || i.variantLabel === null || typeof i.variantLabel === 'string')
  )
}

export function parseStoredCart(raw: string | null | undefined): CartItem[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter(isCartItem).map((item) => ({
    ...item,
    variantId: item.variantId ?? null,
    variantLabel: item.variantLabel ?? null,
  }))
}

export function readStoredQuantities(storage: StorageLike, clientId: string): Record<string, number> {
  try {
    return parseStoredQuantities(storage.getItem(cartQuantitiesKey(clientId)))
  } catch {
    return {}
  }
}

export function readStoredCart(storage: StorageLike, clientId: string): CartItem[] {
  try {
    return parseStoredCart(storage.getItem(cartSnapshotKey(clientId)))
  } catch {
    return []
  }
}

/** Write BOTH scoped keys on every cart change (callers gate on restore
 *  completion so the first mount commit can't clobber the saved cart). */
export function persistCart(
  storage: StorageLike,
  clientId: string,
  quantities: Record<string, number>,
  cart: CartItem[]
): void {
  try {
    storage.setItem(cartQuantitiesKey(clientId), JSON.stringify(quantities))
    storage.setItem(cartSnapshotKey(clientId), JSON.stringify(cart))
  } catch {
    // Quota / private-mode write failure: the in-memory cart keeps working,
    // persistence simply resumes on the next change. Never break ordering.
  }
}

/** #112: delete ONE order line (review page "Hapus"). Writes BOTH scoped keys
 *  so the row cannot resurrect when the client returns to the catalog — the
 *  quantities map is the durable source of truth, the snapshot must agree.
 *  Line identity goes through lineIdOf (cart/schema/UI/reorder spine):
 *  deleting a variant line must never touch the flat line of the same product. */
export function removeStoredCartLine(
  storage: StorageLike,
  clientId: string,
  lineId: string
): CartItem[] {
  const quantities = readStoredQuantities(storage, clientId)
  delete quantities[lineId]
  const remaining = readStoredCart(storage, clientId).filter(
    (i) => lineIdOf(i.productId, i.variantId ?? null) !== lineId
  )
  persistCart(storage, clientId, quantities, remaining)
  return remaining
}

/** Remove this client's cart keys (plus the legacy key). Order success, or
 *  anywhere the current client's id is known. */
export function clearCartStorage(storage: StorageLike, clientId: string): void {
  try {
    storage.removeItem(cartQuantitiesKey(clientId))
    storage.removeItem(cartSnapshotKey(clientId))
    storage.removeItem(LEGACY_CART_KEY)
  } catch {
    // best-effort
  }
}

/** Remove cart keys for EVERY client in this tab — logout hardening. */
export function clearAllCartStorage(storage: IterableStorageLike): void {
  try {
    const doomed: string[] = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key && isCartKey(key)) doomed.push(key)
    }
    for (const key of doomed) storage.removeItem(key)
    storage.removeItem(LEGACY_CART_KEY)
  } catch {
    // best-effort
  }
}
