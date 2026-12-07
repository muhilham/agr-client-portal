// #107 — cart model shared by the catalog and the review page.
//
// The catalog owns the durable state (`quantities`, keyed by order-line id:
// variantId for #90 chips, productId for flat rows). The materialized
// `CartItem[]` is ALWAYS derived from the live catalog so a restored or
// persisted snapshot self-heals against current price/MOQ cliff rules.
// Review-side consumers (shipping rates, pickup, createOrder) still receive
// the materialized `CartItem[]` — unchanged contract.

import type { CatalogProduct } from './catalog'
import { linesOf } from './variantResolver'

export type CartItem = {
  productId: string
  productName: string
  unitPrice: number
  quantity: number
  minQty: number
  unit: string
  /** #90: concrete variant line bound to the cart row; null = flat row. */
  variantId?: string | null
  variantLabel?: string | null
}

/** Single source of truth for catalog→cart derivation (was inlined in
 *  CatalogView; the persisted snapshot must equal exactly what the catalog
 *  renders, or catalog and review disagree). */
export function deriveCart(
  catalog: CatalogProduct[],
  quantities: Record<string, number>
): CartItem[] {
  // #90: the cart holds ORDER LINES, not products — a variant-mode product
  // can contribute several rows (1kg × 5 and 200g × 10 side by side).
  return catalog.flatMap((p) =>
    linesOf(p)
      .filter((l) => (quantities[l.lineId] ?? 0) >= l.minQty)
      .map((l) => ({
        productId: p.id,
        productName: p.name,
        unitPrice: l.effectivePrice,
        quantity: quantities[l.lineId],
        minQty: l.minQty,
        unit: p.unit,
        variantId: p.variants.length > 0 ? l.variantId : null,
        variantLabel: p.variants.length > 0 ? l.label : null,
      }))
  )
}
