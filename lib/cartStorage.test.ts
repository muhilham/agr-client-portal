import { describe, expect, it } from 'vitest'
import {
  LEGACY_CART_KEY,
  cartQuantitiesKey,
  cartSnapshotKey,
  clearAllCartStorage,
  clearCartStorage,
  isCartKey,
  parseStoredCart,
  parseStoredQuantities,
  persistCart,
  readStoredCart,
  readStoredQuantities,
  removeStoredCartLine,
  type StorageLike,
} from './cartStorage'
import type { CartItem } from './cart'

/** sessionStorage stand-in (also exercises the Web Storage index API). */
class FakeStorage {
  private map = new Map<string, string>()
  get length(): number {
    return this.map.size
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
}

const item = (over: Partial<CartItem> = {}): CartItem => ({
  productId: 'p1',
  productName: 'Gayo',
  unitPrice: 150000,
  quantity: 5,
  minQty: 5,
  unit: 'kg',
  variantId: null,
  variantLabel: null,
  ...over,
})

describe('storage keys (#107 client scoping)', () => {
  it('scopes both keys by client id', () => {
    expect(cartQuantitiesKey('c-1')).toBe('cart-quantities:c-1')
    expect(cartSnapshotKey('c-1')).toBe('cart:c-1')
  })

  it('client A never resolves client B keys', () => {
    expect(cartQuantitiesKey('a')).not.toBe(cartQuantitiesKey('b'))
    expect(cartSnapshotKey('a')).not.toBe(cartSnapshotKey('b'))
  })

  it('isCartKey matches cart keys only', () => {
    expect(isCartKey(LEGACY_CART_KEY)).toBe(true)
    expect(isCartKey('cart:c-1')).toBe(true)
    expect(isCartKey('cart-quantities:c-1')).toBe(true)
    expect(isCartKey('theme')).toBe(false)
    expect(isCartKey('orders-filter')).toBe(false)
  })
})

describe('parseStoredQuantities', () => {
  it('parses a valid quantities map', () => {
    expect(parseStoredQuantities('{"v1kg":5,"p1":2}')).toEqual({ v1kg: 5, p1: 2 })
  })

  it('bad JSON → {}', () => {
    expect(parseStoredQuantities('{{{')).toEqual({})
    expect(parseStoredQuantities(null)).toEqual({})
    expect(parseStoredQuantities(undefined)).toEqual({})
    expect(parseStoredQuantities('')).toEqual({})
  })

  it('non-object payloads → {}', () => {
    expect(parseStoredQuantities('[1,2]')).toEqual({})
    expect(parseStoredQuantities('"cart"')).toEqual({})
    expect(parseStoredQuantities('null')).toEqual({})
  })

  it('drops junk entries: non-numeric, <=0, NaN, Infinity', () => {
    const raw = JSON.stringify({
      good: 3,
      zero: 0,
      neg: -2,
      str: '4',
      nan: null,
    })
    const parsed = parseStoredQuantities(raw)
    expect(parsed).toEqual({ good: 3 })
    expect(parseStoredQuantities(JSON.stringify({ x: Number.NaN }))).toEqual({})
  })
})

describe('parseStoredCart', () => {
  it('parses a valid snapshot', () => {
    expect(parseStoredCart(JSON.stringify([item()]))).toEqual([item()])
  })

  it('bad JSON / non-array → []', () => {
    expect(parseStoredCart('nope{')).toEqual([])
    expect(parseStoredCart(null)).toEqual([])
    expect(parseStoredCart('{"productId":"p1"}')).toEqual([])
  })

  it('drops malformed rows, keeps valid ones', () => {
    const raw = JSON.stringify([
      item(),
      { productId: 'p2' }, // junk: missing fields
      { ...item(), productId: '' }, // empty id
      { ...item(), quantity: 0 }, // removed rows never render
      { ...item(), unitPrice: -1 }, // negative price
      null,
      'cart',
    ])
    expect(parseStoredCart(raw)).toEqual([item()])
  })

  it('normalizes missing variant fields to null (flat rows)', () => {
    const raw = JSON.stringify([{ productId: 'p1', productName: 'A', unitPrice: 1, quantity: 1, minQty: 1, unit: 'kg' }])
    const [row] = parseStoredCart(raw)
    expect(row.variantId).toBeNull()
    expect(row.variantLabel).toBeNull()
  })
})

describe('persist / read roundtrip', () => {
  it('writes BOTH scoped keys and reads them back equal', () => {
    const storage = new FakeStorage()
    const quantities = { v1kg: 5 }
    const cart = [item({ productId: 'p9', variantId: 'v1kg', variantLabel: '1kg' })]
    persistCart(storage, 'c-1', quantities, cart)
    expect(readStoredQuantities(storage, 'c-1')).toEqual(quantities)
    expect(readStoredCart(storage, 'c-1')).toEqual(cart)
  })

  it('client isolation: B reads neither A key', () => {
    const storage = new FakeStorage()
    persistCart(storage, 'a', { p1: 5 }, [item()])
    expect(readStoredQuantities(storage, 'b')).toEqual({})
    expect(readStoredCart(storage, 'b')).toEqual([])
  })

  it('setItem failures (quota/private mode) never throw to the caller', () => {
    const hostile: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      removeItem: () => {},
    }
    expect(() => persistCart(hostile, 'c-1', { p1: 1 }, [item()])).not.toThrow()
  })

  it('getItem failures degrade to empty restore', () => {
    const hostile: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {},
      removeItem: () => {},
    }
    expect(readStoredQuantities(hostile, 'c-1')).toEqual({})
    expect(readStoredCart(hostile, 'c-1')).toEqual([])
  })
})

describe('clear', () => {
  it('clearCartStorage removes both scoped keys + legacy, spares others', () => {
    const storage = new FakeStorage()
    persistCart(storage, 'c-1', { p1: 1 }, [item()])
    storage.setItem(LEGACY_CART_KEY, '[stale]')
    storage.setItem('theme', 'dark')
    clearCartStorage(storage, 'c-1')
    expect(storage.getItem(cartQuantitiesKey('c-1'))).toBeNull()
    expect(storage.getItem(cartSnapshotKey('c-1'))).toBeNull()
    expect(storage.getItem(LEGACY_CART_KEY)).toBeNull()
    expect(storage.getItem('theme')).toBe('dark')
  })

  it('clearAllCartStorage removes every client cart keys on logout', () => {
    const storage = new FakeStorage()
    persistCart(storage, 'a', { p1: 1 }, [item()])
    persistCart(storage, 'b', { p2: 2 }, [item({ productId: 'p2', quantity: 2 })])
    storage.setItem(LEGACY_CART_KEY, '[stale]')
    storage.setItem('auth-thing', 'keep')
    clearAllCartStorage(storage)
    expect(storage.getItem(cartQuantitiesKey('a'))).toBeNull()
    expect(storage.getItem(cartSnapshotKey('b'))).toBeNull()
    expect(storage.getItem(LEGACY_CART_KEY)).toBeNull()
    expect(storage.getItem('auth-thing')).toBe('keep')
    expect(storage.length).toBe(1)
  })
})

describe('#112 removeStoredCartLine', () => {
  it('removes the line from BOTH scoped keys and returns the remaining snapshot', () => {
    const storage = new FakeStorage()
    const keep = item({ productId: 'p2', quantity: 3 })
    persistCart(storage, 'c-1', { p1: 5, p2: 3 }, [item(), keep])

    const remaining = removeStoredCartLine(storage, 'c-1', 'p1')

    expect(remaining).toEqual([keep])
    expect(readStoredQuantities(storage, 'c-1')).toEqual({ p2: 3 })
    expect(readStoredCart(storage, 'c-1')).toEqual([keep])
  })

  it('keys on variantId ?? productId: neither direction of a same-product pair is collateral', () => {
    const storage = new FakeStorage()
    const flat = item({ productId: 'p1', quantity: 6 })
    const variant = item({ productId: 'p1', variantId: 'v1', variantLabel: '1kg', quantity: 2 })
    persistCart(storage, 'c-1', { p1: 6, v1: 2 }, [flat, variant])

    // Removing the variant line keeps the flat line of the SAME product.
    const afterVariant = removeStoredCartLine(storage, 'c-1', 'v1')
    expect(afterVariant).toEqual([flat])
    expect(readStoredQuantities(storage, 'c-1')).toEqual({ p1: 6 })

    // And symmetrically: removing the flat line keeps the variant line.
    persistCart(storage, 'c-1', { p1: 6, v1: 2 }, [flat, variant])
    const afterFlat = removeStoredCartLine(storage, 'c-1', 'p1')
    expect(afterFlat).toEqual([expect.objectContaining({ productId: 'p1', variantId: 'v1' })])
    expect(readStoredQuantities(storage, 'c-1')).toEqual({ v1: 2 })
  })

  it('missing/empty storage is safe: returns [] and rewrites both keys as empty-valid', () => {
    const storage = new FakeStorage()

    expect(removeStoredCartLine(storage, 'c-1', 'p1')).toEqual([])
    // Both keys now hold parseable empties — restore side reads them as no cart.
    expect(storage.getItem(cartQuantitiesKey('c-1'))).toBe('{}')
    expect(storage.getItem(cartSnapshotKey('c-1'))).toBe('[]')
    expect(readStoredQuantities(storage, 'c-1')).toEqual({})
    expect(readStoredCart(storage, 'c-1')).toEqual([])
  })

  it('corrupt stored values degrade to empty and are rewritten clean (never throws)', () => {
    const storage = new FakeStorage()
    storage.setItem(cartQuantitiesKey('c-1'), '}{not json')
    storage.setItem(cartSnapshotKey('c-1'), '"not an array"')

    expect(removeStoredCartLine(storage, 'c-1', 'p1')).toEqual([])
    expect(JSON.parse(storage.getItem(cartQuantitiesKey('c-1'))!)).toEqual({})
    expect(JSON.parse(storage.getItem(cartSnapshotKey('c-1'))!)).toEqual([])
  })

  it('client isolation: removing under c-1 leaves c-2 keys byte-identical', () => {
    const storage = new FakeStorage()
    const c2Qty = JSON.stringify({ p9: 9 })
    const c2Snap = JSON.stringify([item({ productId: 'p9', quantity: 9 })])
    storage.setItem(cartQuantitiesKey('c-2'), c2Qty)
    storage.setItem(cartSnapshotKey('c-2'), c2Snap)
    persistCart(storage, 'c-1', { p1: 5 }, [item()])

    removeStoredCartLine(storage, 'c-1', 'p1')

    expect(storage.getItem(cartQuantitiesKey('c-2'))).toBe(c2Qty)
    expect(storage.getItem(cartSnapshotKey('c-2'))).toBe(c2Snap)
  })

  it('storage that throws on read or write never propagates (quota / private mode)', () => {
    const hostile: StorageLike = {
      getItem() {
        throw new Error('SecurityError')
      },
      setItem() {
        throw new Error('QuotaExceeded')
      },
      removeItem() {
        throw new Error('SecurityError')
      },
    }
    expect(removeStoredCartLine(hostile, 'c-1', 'p1')).toEqual([])
  })

  it('unknown lineId rewrites the keys without losing any row', () => {
    const storage = new FakeStorage()
    persistCart(storage, 'c-1', { p1: 5 }, [item()])

    const remaining = removeStoredCartLine(storage, 'c-1', 'ghost')

    expect(remaining).toEqual([item()])
    expect(readStoredQuantities(storage, 'c-1')).toEqual({ p1: 5 })
  })
})
