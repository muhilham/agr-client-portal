// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AddressDisplay, RateOption } from '@/lib/shipping'

const { mockGetCartClientId, mockGetShippingRates, mockGetPickupInfo, mockCreateOrder, mockRouter } =
  vi.hoisted(() => ({
    mockGetCartClientId: vi.fn(),
    mockGetShippingRates: vi.fn(),
    mockGetPickupInfo: vi.fn(),
    mockCreateOrder: vi.fn(),
    mockRouter: { replace: vi.fn(), push: vi.fn() },
  }))

vi.mock('next/navigation', () => ({ useRouter: () => mockRouter }))
vi.mock('next/link', async () => {
  const React = await import('react')
  return {
    default: (props: { href?: string; children?: import('react').ReactNode }) =>
      React.createElement('a', { href: props.href ?? '#' }, props.children),
  }
})
vi.mock('../_actions/getCartClientId', () => ({ getCartClientId: mockGetCartClientId }))
vi.mock('../_actions/createOrder', () => ({ createOrder: mockCreateOrder }))
vi.mock('../_actions/getShippingRates', () => ({ getShippingRates: mockGetShippingRates }))
vi.mock('../_actions/getPickupInfo', () => ({ getPickupInfo: mockGetPickupInfo }))

import OrderReviewPage from './page'
import type { CartItem } from '@/lib/cart'
import { cartQuantitiesKey, cartSnapshotKey } from '@/lib/cartStorage'

const cartItem: CartItem = {
  productId: 'p1',
  productName: 'Gayo Wine Natural',
  unitPrice: 150000,
  quantity: 6,
  minQty: 5,
  unit: 'kg',
  variantId: null,
  variantLabel: null,
}

const address: AddressDisplay = {
  recipient_name: 'Budi',
  address_line: 'Jl. Kopi 1',
  postal_code: '10110',
  id: 'addr-1',
}

const rate: RateOption = {
  courier_code: 'jne',
  courier_name: 'JNE',
  service_code: 'REG',
  service_name: 'Reguler',
  etd: '2-3 hari',
  price: 12000,
}

const noAddressRates = { ok: false, error: 'NO_ADDRESS' } as const

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

beforeEach(() => {
  mockGetShippingRates.mockResolvedValue(noAddressRates)
  mockGetPickupInfo.mockResolvedValue({ ok: false, error: 'ORIGIN_NOT_CONFIGURED' })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

describe('#107 review page scoped snapshot load', () => {
  it('does NOT redirect while clientId resolution is in flight, then redirects only once loaded empty', async () => {
    let resolveClientId: (id: string | null) => void = () => {}
    mockGetCartClientId.mockReturnValue(
      new Promise<string | null>((resolve) => {
        resolveClientId = resolve
      })
    )

    render(<OrderReviewPage />)

    // Several macrotasks in — still pending — the empty-cart redirect must NOT fire.
    await act(async () => {
      await tick(10)
    })
    expect(mockRouter.replace).not.toHaveBeenCalled()
    expect(screen.getByText('Review Pesanan')).toBeVisible()

    // Resolution lands with a genuinely empty scoped snapshot → redirect now.
    await act(async () => {
      resolveClientId('c-1')
      await tick(0)
    })
    expect(mockRouter.replace).toHaveBeenCalledWith('/portal')
  })

  it('renders the client-scoped snapshot once loaded and stays put', async () => {
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([cartItem]))
    mockGetCartClientId.mockResolvedValue('c-1')

    render(<OrderReviewPage />)

    const row = await screen.findByTestId('order-item-p1')
    expect(row).toHaveTextContent('Gayo Wine Natural')
    expect(row).toHaveTextContent('6 kg')
    expect(mockRouter.replace).not.toHaveBeenCalled()
  })

  it('treats a corrupt snapshot as empty (redirect after load)', async () => {
    sessionStorage.setItem(cartSnapshotKey('c-1'), '}{not json')
    mockGetCartClientId.mockResolvedValue('c-1')

    render(<OrderReviewPage />)

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/portal'))
  })

  it('redirects when no client resolves (unauthenticated / inactive)', async () => {
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([cartItem]))
    mockGetCartClientId.mockResolvedValue(null)

    render(<OrderReviewPage />)

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/portal'))
    expect(screen.queryByTestId('order-item-p1')).toBeNull()
  })

  it('ignores a snapshot written under another client id', async () => {
    sessionStorage.setItem(cartSnapshotKey('c-VICTIM'), JSON.stringify([cartItem]))
    mockGetCartClientId.mockResolvedValue('c-1')

    render(<OrderReviewPage />)

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/portal'))
  })
})

describe('#107 post-order clear', () => {
  it('clears BOTH scoped keys and navigates to confirmation on success', async () => {
    // Distinct quantity from other tests: the page's module-level rates
    // throttle keys on the items signature, so an identical cart would be
    // silently swallowed within 1500ms.
    const cartItem7 = { ...cartItem, quantity: 7 }
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([cartItem7]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p1: 7 }))
    mockGetCartClientId.mockResolvedValue('c-1')
    mockGetShippingRates.mockResolvedValue({
      ok: true,
      kind: 'rates',
      rates: [rate],
      address,
      addresses: [],
    } as never)
    mockCreateOrder.mockResolvedValue({
      ok: true,
      id: 'o-1',
      order_number: 'AGR-2026-0001',
      idempotent: false,
    })

    render(<OrderReviewPage />)

    const courier = await screen.findByTestId('courier-option-jne')
    await act(async () => {
      fireEvent.click(courier)
    })
    const confirm = screen.getByTestId('confirm-order-button')
    await waitFor(() => expect(confirm).toBeEnabled())
    await act(async () => {
      fireEvent.click(confirm)
    })

    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith(expect.stringContaining('/portal/order/confirmation'))
    )
    expect(sessionStorage.getItem(cartSnapshotKey('c-1'))).toBeNull()
    expect(sessionStorage.getItem(cartQuantitiesKey('c-1'))).toBeNull()
    // server-side payload still carries the materialized lines (#90 contract)
    expect(mockCreateOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [{ productId: 'p1', quantity: 7 }],
      })
    )
  })
})

describe('#112 per-line "Hapus" on review', () => {
  // Fresh product ids per test: the page's module-level rates throttle keys
  // on the items signature, so identical signatures across tests would be
  // swallowed within 1500ms and starve the re-quote assertions.
  const line = (over: Partial<CartItem>): CartItem => ({ ...cartItem, ...over })
  const ratesOk = () =>
    mockGetShippingRates.mockResolvedValue({
      ok: true,
      kind: 'rates',
      rates: [rate],
      address,
      addresses: [],
    } as never)

  beforeEach(() => {
    // Defensive per-test reset: vi.restoreAllMocks() in the file-level
    // afterEach already clears these in Vitest ^3.2, but the assertions
    // below (not.toHaveBeenCalled, calls[0]) must not depend on that.
    mockRouter.replace.mockClear()
    mockRouter.push.mockClear()
    mockGetShippingRates.mockClear()
    mockCreateOrder.mockClear()
    mockGetCartClientId.mockResolvedValue('c-1')
  })

  it('dropping a row removes it, recomputes Subtotal, and re-quotes with the reduced items', async () => {
    const a = line({ productId: 'p112a', quantity: 6 })
    const b = line({ productId: 'p112b', unitPrice: 20000, quantity: 9 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([a, b]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112a: 6, p112b: 9 }))
    ratesOk()

    render(<OrderReviewPage />)

    // Gate on a rates-dependent element: React flushes passive effects in a
    // task AFTER the commit that renders rows, so findByTestId('order-item-…')
    // can resolve before the mount quote has fired (this exact race was the
    // cold-run flake on main's #107 suite pattern).
    await screen.findByTestId('courier-option-jne')
    expect(screen.getByTestId('shipping-subtotal')).toHaveTextContent('Rp 1.080.000')
    const callsAtMount = mockGetShippingRates.mock.calls.length
    expect(callsAtMount).toBeGreaterThanOrEqual(1)
    expect(mockGetShippingRates.mock.lastCall![0]).toMatchObject({
      items: [{ productId: 'p112a', quantity: 6 }, { productId: 'p112b', quantity: 9 }],
    })

    fireEvent.click(screen.getByTestId('remove-item-p112b'))

    await waitFor(() => expect(screen.queryByTestId('order-item-p112b')).toBeNull())
    expect(screen.getByTestId('order-item-p112a')).toBeVisible()
    expect(screen.getByTestId('shipping-subtotal')).toHaveTextContent('Rp 900.000')
    // New cart shape → new ratesKey signature → throttle bypassed → re-quote.
    await waitFor(() => expect(mockGetShippingRates.mock.calls.length).toBeGreaterThan(callsAtMount))
    expect(mockGetShippingRates.mock.lastCall![0]).toMatchObject({
      items: [{ productId: 'p112a', quantity: 6 }],
    })
  })

  it('persists removal into BOTH storage keys; deleting a variant line keeps the flat line of the same product', async () => {
    const flat = line({ productId: 'p112c', quantity: 6 })
    const variant = line({ productId: 'p112c', variantId: 'v112c', variantLabel: '1kg', quantity: 2, unitPrice: 95000, minQty: 1 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([flat, variant]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112c: 6, v112c: 2 }))
    ratesOk()

    render(<OrderReviewPage />)

    await screen.findByTestId('order-item-v112c')
    // #112: per-row a11y name — testid-scoped so a label regression fails
    // (getByRole+name would just resolve a different element). Both rows
    // coexist with unambiguous names, no separator artifacts.
    expect(screen.getByTestId('remove-item-v112c')).toHaveAccessibleName(
      'Hapus Gayo Wine Natural 1kg dari pesanan'
    )
    expect(screen.getByTestId('remove-item-p112c')).toHaveAccessibleName(
      'Hapus Gayo Wine Natural dari pesanan'
    )

    fireEvent.click(screen.getByTestId('remove-item-v112c'))

    await waitFor(() => expect(screen.queryByTestId('order-item-v112c')).toBeNull())
    expect(screen.getByTestId('order-item-p112c')).toBeVisible()
    expect(JSON.parse(sessionStorage.getItem(cartQuantitiesKey('c-1'))!)).toEqual({ p112c: 6 })
    expect(JSON.parse(sessionStorage.getItem(cartSnapshotKey('c-1'))!)).toEqual([flat])
  })

  it('removing the last row redirects to the catalog and empties both storage keys', async () => {
    const solo = line({ productId: 'p112d', quantity: 6 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([solo]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112d: 6 }))
    ratesOk()

    render(<OrderReviewPage />)

    await screen.findByTestId('order-item-p112d')
    expect(mockRouter.replace).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('remove-item-p112d'))

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/portal'))
    expect(JSON.parse(sessionStorage.getItem(cartQuantitiesKey('c-1'))!)).toEqual({})
    expect(JSON.parse(sessionStorage.getItem(cartSnapshotKey('c-1'))!)).toEqual([])
  })

  it('confirm after a removal orders only the remaining lines under a FRESH idempotency token', async () => {
    // Deterministic uuid source so the token ROTATION itself is observable.
    let uuidSeq = 0
    vi.stubGlobal('crypto', {
      randomUUID: () => `11111111-1111-4111-8111-00000000${String(++uuidSeq).padStart(4, '0')}`,
    })
    const a = line({ productId: 'p112e', quantity: 6 })
    const b = line({ productId: 'p112f', unitPrice: 20000, quantity: 2, minQty: 1 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([a, b]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112e: 6, p112f: 2 }))
    ratesOk()
    mockCreateOrder
      .mockResolvedValueOnce({ ok: false, error_code: 'VALIDATION', message: 'Gagal (probe)' })
      .mockResolvedValue({ ok: true, id: 'o-9', order_number: 'AGR-2026-0009', idempotent: false })

    render(<OrderReviewPage />)

    // First confirm fails — that keeps the page alive to observe the token
    // minted for THIS cart shape before anything is removed.
    const courier = await screen.findByTestId('courier-option-jne')
    fireEvent.click(courier)
    await waitFor(() => expect(screen.getByTestId('confirm-order-button')).toBeEnabled())
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-order-button'))
    })
    await waitFor(() => expect(screen.getByTestId('order-error')).toHaveTextContent('Gagal (probe)'))
    expect(mockCreateOrder).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('remove-item-p112f'))
    await waitFor(() => expect(screen.queryByTestId('order-item-p112f')).toBeNull())
    // #112: the stale error reported for the OLD cart shape must not keep
    // screaming above a cart that no longer has the offending line.
    expect(screen.queryByTestId('order-error')).toBeNull()

    // Re-quote cleared the courier selection → re-pick, then confirm.
    const courier2 = await screen.findByTestId('courier-option-jne')
    fireEvent.click(courier2)
    await waitFor(() => expect(screen.getByTestId('confirm-order-button')).toBeEnabled())
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-order-button'))
    })

    await waitFor(() => expect(mockCreateOrder).toHaveBeenCalledTimes(2))
    const [first, second] = mockCreateOrder.mock.calls
    expect(first[0]).toMatchObject({ items: [{ productId: 'p112e', quantity: 6 }, { productId: 'p112f', quantity: 2 }] })
    expect(second[0]).toMatchObject({ items: [{ productId: 'p112e', quantity: 6 }] })
    expect(first[0].cartToken).not.toBe(second[0].cartToken)
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith(expect.stringContaining('/portal/order/confirmation'))
    )
  })

  it('Hapus is inert while an order submission is in flight', async () => {
    const solo = line({ productId: 'p112g', quantity: 6 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([solo]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112g: 6 }))
    ratesOk()
    let release: (v: unknown) => void = () => {}
    mockCreateOrder.mockReturnValue(
      new Promise((resolve) => {
        release = resolve
      })
    )

    render(<OrderReviewPage />)

    const courier = await screen.findByTestId('courier-option-jne')
    fireEvent.click(courier)
    await waitFor(() => expect(screen.getByTestId('confirm-order-button')).toBeEnabled())
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-order-button'))
    })
    await waitFor(() => expect(screen.getByTestId('remove-item-p112g')).toBeDisabled())

    // The inert click must not drop the row (deleting mid-create races the
    // in-flight order payload).
    fireEvent.click(screen.getByTestId('remove-item-p112g'))
    expect(screen.getByTestId('order-item-p112g')).toBeVisible()

    release({ ok: true, id: 'o-10', order_number: 'AGR-2026-0010', idempotent: false })
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith(expect.stringContaining('/portal/order/confirmation'))
    )
  })
  it('after a removal, focus moves to the items card and the status region announces it (WCAG 2.4.3/4.1.3)', async () => {
    const a = line({ productId: 'p112h', quantity: 6 })
    const b = line({ productId: 'p112i', unitPrice: 20000, quantity: 2, minQty: 1 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([a, b]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112h: 6, p112i: 2 }))
    ratesOk()

    render(<OrderReviewPage />)
    await screen.findByTestId('order-item-p112i')

    const btn = screen.getByTestId('remove-item-p112i')
    btn.focus()
    expect(document.activeElement).toBe(btn)

    fireEvent.click(btn)

    await waitFor(() => expect(screen.queryByTestId('order-item-p112i')).toBeNull())
    expect(screen.getByTestId('item-removal-status')).toHaveTextContent(
      'Dihapus: Gayo Wine Natural — 6 item tersisa'
    )
    // Activated element unmounted — focus must land on a stable, NAMED node,
    // not <body> (WCAG 2.4.3), and the live region must sit OUTSIDE the
    // focused card so focus-reading and the polite update never race.
    const card = screen.getByTestId('order-items-card')
    expect(document.activeElement).toBe(card)
    expect(card).toHaveAccessibleName('Item Pesanan')
    expect(card.contains(screen.getByTestId('item-removal-status'))).toBe(false)

    // Same productName, different line: the quantity-count suffix guarantees a
    // second removal is a text mutation — aria-live never re-announces
    // identical text. NOTE: jsdom only — with the mocked router the page never
    // unmounts; in production this last removal redirects to /portal and the
    // empty-cart branch below is what commits before the SPA transition.
    fireEvent.click(screen.getByTestId('remove-item-p112h'))
    await waitFor(() =>
      expect(screen.getByTestId('item-removal-status')).toHaveTextContent(
        'Keranjang kosong — kembali ke katalog'
      )
    )
  })

  it('mints unique, uuid-shaped tokens even without crypto.randomUUID (insecure-context fallback)', async () => {
    // Strip randomUUID, keep a deterministic getRandomValues: two mints must
    // still produce distinct tokens the server schema would accept.
    let call = 0
    vi.stubGlobal('crypto', {
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i++) arr[i] = (call * 31 + i * 7 + 3) % 256
        call++
        return arr
      },
    })
    const a = line({ productId: 'p112j', quantity: 6 })
    const b = line({ productId: 'p112k', unitPrice: 20000, quantity: 2, minQty: 1 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([a, b]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112j: 6, p112k: 2 }))
    ratesOk()
    mockCreateOrder
      .mockResolvedValueOnce({ ok: false, error_code: 'VALIDATION', message: 'Gagal (probe)' })
      .mockResolvedValue({ ok: true, id: 'o-11', order_number: 'AGR-2026-0011', idempotent: false })

    render(<OrderReviewPage />)

    const courier = await screen.findByTestId('courier-option-jne')
    fireEvent.click(courier)
    await waitFor(() => expect(screen.getByTestId('confirm-order-button')).toBeEnabled())
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-order-button'))
    })
    await waitFor(() => expect(screen.getByTestId('order-error')).toHaveTextContent('Gagal (probe)'))

    fireEvent.click(screen.getByTestId('remove-item-p112k'))
    await waitFor(() => expect(screen.queryByTestId('order-item-p112k')).toBeNull())

    const courier2 = await screen.findByTestId('courier-option-jne')
    fireEvent.click(courier2)
    await waitFor(() => expect(screen.getByTestId('confirm-order-button')).toBeEnabled())
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-order-button'))
    })
    await waitFor(() => expect(mockCreateOrder).toHaveBeenCalledTimes(2))

    const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    const [first, second] = mockCreateOrder.mock.calls
    expect(first[0].cartToken).toMatch(UUID_V4)
    expect(second[0].cartToken).toMatch(UUID_V4)
    expect(first[0].cartToken).not.toBe(second[0].cartToken)
  })
  it('submits WITHOUT a cartToken key when the environment mints none at all', async () => {
    // No randomUUID, no getRandomValues: mint returns undefined and the
    // payload omits the key — schema-legal "no idempotency", not INVALID_INPUT.
    vi.stubGlobal('crypto', {})
    const solo = line({ productId: 'p112l', quantity: 6 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([solo]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112l: 6 }))
    ratesOk()
    mockCreateOrder.mockResolvedValue({ ok: true, id: 'o-12', order_number: 'AGR-2026-0012', idempotent: false })

    render(<OrderReviewPage />)

    const courier = await screen.findByTestId('courier-option-jne')
    fireEvent.click(courier)
    await waitFor(() => expect(screen.getByTestId('confirm-order-button')).toBeEnabled())
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-order-button'))
    })

    await waitFor(() => expect(mockCreateOrder).toHaveBeenCalledTimes(1))
    // `in` semantics: catches a payload that re-added the key with undefined.
    expect('cartToken' in mockCreateOrder.mock.calls[0][0]).toBe(false)
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith(expect.stringContaining('/portal/order/confirmation'))
    )
  })

  it('a removal drops an active manual-shipping choice (documented re-quote consequence)', async () => {
    // Pinning the ISSUE item-3 mechanism: the same effect that re-quotes
    // also runs setIsManual(false) inside loadShippingRates — ANY re-quote
    // trigger drops manual mode, cart-shape changes here and #101 address
    // switches alike (both change the ratesKey and run the same body).
    // Documented, chosen.
    const a = line({ productId: 'p112m', quantity: 6 })
    const b = line({ productId: 'p112n', unitPrice: 20000, quantity: 2, minQty: 1 })
    sessionStorage.setItem(cartSnapshotKey('c-1'), JSON.stringify([a, b]))
    sessionStorage.setItem(cartQuantitiesKey('c-1'), JSON.stringify({ p112m: 6, p112n: 2 }))
    ratesOk()

    render(<OrderReviewPage />)

    await screen.findByTestId('order-item-p112n')
    // The manual toggle only renders under ratesState.kind === 'ready' —
    // wait on a rates-gated element, not the row (which lands on cart load).
    await screen.findByTestId('courier-option-jne')
    fireEvent.click(
      screen.getByRole('button', { name: 'Kurir tidak tersedia? Gunakan ongkir manual' })
    )
    expect(screen.getByTestId('shipping-total-note')).toHaveTextContent('Ongkir akan dihitung admin')

    fireEvent.click(screen.getByTestId('remove-item-p112n'))

    await waitFor(() =>
      expect(screen.getByTestId('shipping-total-note')).toHaveTextContent(
        'Pilih kurir untuk melihat total akhir'
      )
    )
  })
})
