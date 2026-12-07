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
