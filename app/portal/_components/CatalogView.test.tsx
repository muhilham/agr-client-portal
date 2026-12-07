// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import type { CatalogProduct } from '@/lib/catalog'
import { deriveCart, type CartItem } from '@/lib/cart'
import CatalogView from './CatalogView'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
}))
vi.mock('next/image', async () => {
  const React = await import('react')
  return {
    default: (props: { src?: string; alt?: string }) =>
      React.createElement('img', { src: props.src ?? '', alt: props.alt ?? '' }),
  }
})
vi.mock('next/link', async () => {
  const React = await import('react')
  return {
    default: (props: { href?: string; children?: import('react').ReactNode }) =>
      React.createElement('a', { href: props.href ?? '#' }, props.children),
  }
})
vi.mock('@/lib/analytics/gtag', () => ({ trackReorderFromReminder: vi.fn() }))
vi.mock('@/lib/analytics/reminder-src', () => ({ stripSrcParamFromUrl: vi.fn() }))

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

const CLIENT = { id: 'c-1', name: 'Kopi Enak', company_name: 'PT Kopi Enak' }

function renderItem(catalog: CatalogProduct[], props: Partial<ComponentProps<typeof CatalogView>> = {}) {
  return render(
    <CatalogView
      client={CLIENT}
      email="buyer@example.com"
      catalog={catalog}
      credit={null}
      {...props}
    />
  )
}

/** Recorded (key, value) writes to sessionStorage, in order. */
let writes: Array<[string, string]>
const setItemOriginal = Storage.prototype.setItem

beforeEach(() => {
  writes = []
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    writes.push([key, String(value)])
    setItemOriginal.call(this, key, value)
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  sessionStorage.clear()
})

describe('#107 CatalogView cart restore + continuous persist', () => {
  it('restores saved quantities on mount and renders the sticky cart', async () => {
    sessionStorage.setItem('cart-quantities:c-1', JSON.stringify({ p1: 7 }))
    const catalog = [flatProduct()]
    renderItem(catalog)

    const sticky = await screen.findByTestId('sticky-cart')
    expect(sticky).toHaveTextContent('7 item dipilih')
    expect(sticky.textContent).toContain('1.050.000')

    // catalog/review parity: the snapshot on disk equals the live derivation
    expect(JSON.parse(sessionStorage.getItem('cart:c-1')!)).toEqual(
      deriveCart(catalog, { p1: 7 })
    )
  })

  it('never writes the pre-restore empty quantities over the saved cart (clobber guard)', async () => {
    sessionStorage.setItem('cart-quantities:c-1', JSON.stringify({ p1: 7 }))
    renderItem([flatProduct()])
    await screen.findByTestId('sticky-cart')

    const quantitiesWrites = writes.filter(([k]) => k === 'cart-quantities:c-1')
    expect(quantitiesWrites.length).toBeGreaterThan(0)
    // FIRST write to the key already carries the restored map — never '{}'
    expect(quantitiesWrites[0][1]).toBe(JSON.stringify({ p1: 7 }))
    expect(quantitiesWrites.every(([, v]) => v !== '{}')).toBe(true)
  })

  it('bad JSON restores an empty cart without throwing', async () => {
    sessionStorage.setItem('cart-quantities:c-1', '{{{garbage')
    renderItem([flatProduct()])
    expect(screen.queryByTestId('sticky-cart')).toBeNull()
  })

  it('removes the legacy unscoped cart key on mount', () => {
    sessionStorage.setItem('cart', JSON.stringify([
      { productId: 'p1', productName: 'Gayo', unitPrice: 1, quantity: 1, minQty: 1, unit: 'kg' },
    ] satisfies CartItem[]))
    renderItem([flatProduct()])
    expect(sessionStorage.getItem('cart')).toBeNull()
  })

  it('does not restore another client\u2019s cart (client isolation)', async () => {
    const savedQuantities = JSON.stringify({ p1: 7 })
    sessionStorage.setItem('cart-quantities:c-A', savedQuantities)
    renderItem([flatProduct()], { client: { ...CLIENT, id: 'c-B' } })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('sticky-cart')).toBeNull()
    // mounting as B never wipes A's saved cart (the only write to A's key is
    // this test's own seed above, captured by the spy)
    expect(sessionStorage.getItem('cart-quantities:c-A')).toBe(savedQuantities)
    expect(writes.filter(([k]) => k === 'cart-quantities:c-A').every(([, v]) => v === savedQuantities)).toBe(true)
  })

  it('reorder pre-fill wins over the stored cart (race guard)', async () => {
    sessionStorage.setItem('cart-quantities:c-1', JSON.stringify({ p1: 7 }))
    const fetchMock = vi.fn(async () => ({
      json: async () => ({
        items: [
          { product_id: 'p1', product_name: 'Gayo Wine Natural', unit_price: 150000, quantity: 5, variant_id: null },
        ],
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    renderItem([flatProduct()], { reorderOrderId: 'o-9' })

    expect(await screen.findByTestId('reorder-success-toast')).toHaveTextContent(
      '1 item dari pesanan sebelumnya telah ditambahkan'
    )
    const sticky = await screen.findByTestId('sticky-cart')
    expect(sticky).toHaveTextContent('5 item dipilih')

    // reorder REPLACES the cart — the persisted map ends up as the pre-fill,
    // not the old saved {"p1":7}.
    await waitFor(() => {
      expect(JSON.parse(sessionStorage.getItem('cart-quantities:c-1')!)).toEqual({ p1: 5 })
    })
  })

  it('persists live quantity changes and restores them on remount; zero is removed', async () => {
    const catalog = [flatProduct()]
    const { unmount } = renderItem(catalog)

    fireEvent.change(screen.getByTestId('qty-input-p1'), { target: { value: '6' } })
    await waitFor(() => {
      expect(JSON.parse(sessionStorage.getItem('cart-quantities:c-1')!)).toEqual({ p1: 6 })
    })

    // remount (← Kembali ke Katalog / reload / browser Back) restores it
    unmount()
    renderItem(catalog)
    expect(await screen.findByTestId('sticky-cart')).toHaveTextContent('6 item dipilih')

    // decrement to 0 → cart empty on the NEXT mount
    fireEvent.click(screen.getByTestId('qty-decrement-p1')) // 6 -> 5 still >= minQty
    expect(await screen.findByTestId('sticky-cart')).toBeTruthy()
    fireEvent.change(screen.getByTestId('qty-input-p1'), { target: { value: '0' } })
    await waitFor(() => {
      expect(JSON.parse(sessionStorage.getItem('cart-quantities:c-1')!)).toEqual({ p1: 0 })
    })

    unmount()
    renderItem(catalog)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('sticky-cart')).toBeNull()
  })
})
