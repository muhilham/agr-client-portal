import { describe, expect, it } from 'vitest'
import { deriveCart, type CartItem } from './cart'
import type { CatalogProduct } from './catalog'

function flatProduct(overrides: Partial<CatalogProduct> = {}): CatalogProduct {
  return {
    id: 'p1',
    name: 'Gayo Wine Natural',
    description: null,
    unit: 'kg',
    sku: null,
    imageUrl: null,
    effectivePrice: 150000,
    minQty: 5,
    isGlobal: true,
    isClientAssigned: false,
    shipWeightGrams: 1000,
    variants: [],
    ...overrides,
  }
}

function variantProduct(overrides: Partial<CatalogProduct> = {}): CatalogProduct {
  return flatProduct({
    id: 'p9',
    name: 'Kopi Susu Blend',
    effectivePrice: 100000,
    minQty: 1,
    variants: [
      { variantId: 'v200', label: '200g', effectivePrice: 40000, minQty: 3, shipWeightGrams: 200 },
      { variantId: 'v1kg', label: '1kg', effectivePrice: 180000, minQty: 5, shipWeightGrams: 1000 },
    ],
    ...overrides,
  })
}

describe('deriveCart (#107 — single source of truth for catalog→cart)', () => {
  it('includes a flat line once qty reaches minQty', () => {
    const cart = deriveCart([flatProduct()], { p1: 5 })
    expect(cart).toEqual<CartItem[]>([
      {
        productId: 'p1',
        productName: 'Gayo Wine Natural',
        unitPrice: 150000,
        quantity: 5,
        minQty: 5,
        unit: 'kg',
        variantId: null,
        variantLabel: null,
      },
    ])
  })

  it('drops a flat line below minQty (restore re-validates against live rules)', () => {
    expect(deriveCart([flatProduct()], { p1: 4 })).toEqual([])
    expect(deriveCart([flatProduct()], { p1: 0 })).toEqual([])
    expect(deriveCart([flatProduct()], {})).toEqual([])
  })

  it('prices from the live catalog line, not any stored snapshot', () => {
    // A cliff moved: same lineId, new price/MOQ — derivation reflects the NEW rule.
    const old = flatProduct({ minQty: 5, effectivePrice: 150000 })
    const moved = flatProduct({ minQty: 10, effectivePrice: 120000 })
    expect(deriveCart([old], { p1: 7 })).toHaveLength(1)
    expect(deriveCart([moved], { p1: 7 })).toEqual([]) // below the moved cliff min
    const cart = deriveCart([moved], { p1: 10 })
    expect(cart[0].unitPrice).toBe(120000)
  })

  it('#90: variant products contribute independent order lines', () => {
    const cart = deriveCart([variantProduct()], { v1kg: 5, v200: 10 })
    expect(cart).toHaveLength(2)
    const kg = cart.find((i) => i.variantId === 'v1kg')!
    const hg = cart.find((i) => i.variantId === 'v200')!
    expect(kg).toMatchObject({ quantity: 5, unitPrice: 180000, minQty: 5, variantLabel: '1kg' })
    expect(hg).toMatchObject({ quantity: 10, unitPrice: 40000, minQty: 3, variantLabel: '200g' })
  })

  it('keeps only the lines that qualify (partial MOQ failure)', () => {
    const cart = deriveCart([variantProduct()], { v1kg: 5, v200: 2 })
    expect(cart.map((i) => i.variantId)).toEqual(['v1kg'])
  })

  it('is deterministic across multiple derivations (snapshot == render)', () => {
    const catalog = [flatProduct(), variantProduct()]
    const quantities = { p1: 6, v1kg: 5 }
    expect(deriveCart(catalog, quantities)).toEqual(deriveCart(catalog, quantities))
  })
})
