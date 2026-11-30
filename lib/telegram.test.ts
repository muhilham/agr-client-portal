import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  buildOrderNotificationMessage,
  buildOpsOrderUrl,
  sendOrderNotification,
  type OrderNotificationPayload,
} from './telegram'
import { PICKUP_COURIER_CODE, FREE_COURIER_CODE, MANUAL_COURIER_CODE } from './shipping'

// Only sendOrderNotification touches Supabase (notification_logs); the
// message builder is pure. The real createClient() is Next-only.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ insert: async () => ({ error: null }) }),
  }),
}))

function basePayload(overrides: Partial<OrderNotificationPayload> = {}): OrderNotificationPayload {
  return {
    orderId: '11111111-1111-1111-1111-111111111111',
    orderNumber: 'ORD-20260917-001',
    clientName: 'Ganang Bortin Satinto',
    companyName: 'Kertas Kerja',
    items: [{ name: 'Full Robusta - Kertas Kerja', quantity: 5, unitPrice: 150000 }],
    totalAmount: 750000,
    createdAt: new Date('2026-09-17T08:00:00+07:00'),
    ...overrides,
  }
}

describe('buildOrderNotificationMessage — client line (cafe name)', () => {
  it('shows cafe name first with person name in parentheses', () => {
    const msg = buildOrderNotificationMessage(basePayload())
    expect(msg).toContain('👤 <b>Klien:</b> Kertas Kerja (Ganang Bortin Satinto)')
  })

  it('trims whitespace from company name', () => {
    const msg = buildOrderNotificationMessage(basePayload({ companyName: '  Kertas Kerja  ' }))
    expect(msg).toContain('Klien:</b> Kertas Kerja (Ganang')
  })

  it('falls back to person name when companyName is undefined', () => {
    const msg = buildOrderNotificationMessage(basePayload({ companyName: undefined }))
    expect(msg).toContain('👤 <b>Klien:</b> Ganang Bortin Satinto')
    expect(msg).not.toContain('(')
  })

  it('falls back to person name when companyName is empty or whitespace', () => {
    const msg = buildOrderNotificationMessage(basePayload({ companyName: '   ' }))
    expect(msg).toContain('👤 <b>Klien:</b> Ganang Bortin Satinto')
  })

  it("falls back to person name when companyName is '-' placeholder", () => {
    const msg = buildOrderNotificationMessage(basePayload({ companyName: '-' }))
    expect(msg).toContain('👤 <b>Klien:</b> Ganang Bortin Satinto')
    expect(msg).not.toContain('(-)')
  })

  it('falls back to person name when companyName equals clientName (e.g. Yoga/Yoga)', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ clientName: 'Yoga', companyName: 'Yoga' })
    )
    expect(msg).toContain('👤 <b>Klien:</b> Yoga')
    expect(msg).not.toContain('Yoga (Yoga)')
  })

  it('escapes HTML in both cafe and person name', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ clientName: 'A&B <admin>', companyName: 'Kopi & Co' })
    )
    expect(msg).toContain('Klien:</b> Kopi &amp; Co (A&amp;B &lt;admin&gt;)')
  })
})

describe('buildOrderNotificationMessage — regression guards', () => {
  it('includes order number in header', () => {
    const msg = buildOrderNotificationMessage(basePayload())
    expect(msg).toContain('Pesanan Baru — ORD-20260917-001')
  })

  it('formats items with quantity and unit price', () => {
    const msg = buildOrderNotificationMessage(basePayload())
    expect(msg).toContain('• Full Robusta - Kertas Kerja × 5 @ Rp 150.000')
  })

  it('shows computed total for paid courier with cost', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingCourier: 'jne', shippingService: 'Regular', shippingCost: 45000 })
    )
    expect(msg).toContain('Ongkir: Rp 45.000</b> (jne — Regular)')
    expect(msg).toContain('Total: Rp 795.000')
  })

  it('shows manual-shipping note when courier is MANUAL', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingCourier: MANUAL_COURIER_CODE })
    )
    expect(msg).toContain('Pengiriman: Manual (admin)')
    expect(msg).toContain('(ongkir belum dihitung)')
    // The subtotal is printed once, above the shipping line.
    expect(msg.split('Subtotal: Rp 750.000').length - 1).toBe(1)
  })

  it('shows Ambil Sendiri for PICKUP and total without shipping', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingCourier: PICKUP_COURIER_CODE, shippingCost: 0 })
    )
    expect(msg).toContain('Ambil Sendiri')
    expect(msg).toContain('Total: Rp 750.000')
  })

  it('shows Gratis for FREE courier', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingCourier: FREE_COURIER_CODE, shippingCost: 0 })
    )
    expect(msg).toContain('Pengiriman: Gratis')
  })

  it('omits courier-code shipping line when courier is null (legacy orders)', () => {
    const msg = buildOrderNotificationMessage(basePayload({ shippingCourier: undefined }))
    expect(msg).not.toContain('Ongkir')
    expect(msg).toContain('Total: Rp 750.000')
  })
})

describe('buildOrderNotificationMessage — variant size lines (#90)', () => {
  it('renders the server-derived size label on the item line', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({
        items: [
          { name: 'Toraja Sapan', label: '1kg', quantity: 5, unitPrice: 400000 },
          { name: 'Toraja Sapan', label: '200g', quantity: 3, unitPrice: 120000 },
        ],
      })
    )
    expect(msg).toContain('• Toraja Sapan · 1kg × 5 @ Rp 400.000')
    expect(msg).toContain('• Toraja Sapan · 200g × 3 @ Rp 120.000')
  })

  it('flat items keep the old shape (no label → no separator)', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ items: [{ name: 'House Blend', label: null, quantity: 2, unitPrice: 90000 }] })
    )
    expect(msg).toContain('• House Blend × 2 @ Rp 90.000')
  })

  it('escapes HTML in the size label', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ items: [{ name: 'X', label: '1kg <promo>', quantity: 2, unitPrice: 1 }] })
    )
    expect(msg).toContain('• X · 1kg &lt;promo&gt; × 2')
  })
})

// Fabricated fixture: this repo is public, so never paste a live snapshot.
const ADDRESS_SNAPSHOT = {
  id: 'addr-0001',
  label: 'CABANG PUSAT',
  recipient_name: 'CABANG PUSAT',
  phone: '0812-0000-0000',
  address_line: 'Jl. Contoh No.1, Kec. Contoh, Kota Contoh, Jawa Tengah 50123',
  postal_code: '50123',
  latitude: -6.9,
  longitude: 110.4,
}

describe('buildOrderNotificationMessage — shipping address block (#104)', () => {
  it('renders recipient, phone and the snapshot address line', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingAddress: ADDRESS_SNAPSHOT })
    )
    expect(msg).toContain('📦 <b>Kirim ke:</b> CABANG PUSAT · 0812-0000-0000')
    expect(msg).toContain('📍 Jl. Contoh No.1, Kec. Contoh, Kota Contoh, Jawa Tengah 50123')
  })

  it('does not print the postal code twice when the address line already ends with it', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingAddress: ADDRESS_SNAPSHOT })
    )
    expect(msg.split('50123').length - 1).toBe(1)
  })

  it('appends the postal code when the address line lacks it', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({
        shippingAddress: { ...ADDRESS_SNAPSHOT, address_line: 'Jl. Melati No.3, Kota Contoh', postal_code: '50124' },
      })
    )
    expect(msg).toContain('📍 Jl. Melati No.3, Kota Contoh, 50124')
  })

  it('prints the branch label only when it adds information', () => {
    const sameLabel = buildOrderNotificationMessage(
      basePayload({ shippingAddress: ADDRESS_SNAPSHOT })
    )
    expect(sameLabel).toContain('📍 Jl. Contoh No.1')

    const distinctLabel = buildOrderNotificationMessage(
      basePayload({ shippingAddress: { ...ADDRESS_SNAPSHOT, label: 'GUDANG' } })
    )
    expect(distinctLabel).toContain('📍 GUDANG — Jl. Contoh No.1')
  })

  it('drops the phone suffix when the snapshot has no phone', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingAddress: { ...ADDRESS_SNAPSHOT, phone: null } })
    )
    expect(msg).toContain('📦 <b>Kirim ke:</b> CABANG PUSAT\n')
    expect(msg).not.toContain(' · \n')
  })

  it('falls back to the branch label, then the client name, when recipient_name is missing', () => {
    const byLabel = buildOrderNotificationMessage(
      basePayload({ shippingAddress: { ...ADDRESS_SNAPSHOT, recipient_name: '' } })
    )
    expect(byLabel).toContain('📦 <b>Kirim ke:</b> CABANG PUSAT')

    const byClient = buildOrderNotificationMessage(
      basePayload({
        shippingAddress: { ...ADDRESS_SNAPSHOT, recipient_name: '', label: null },
      })
    )
    expect(byClient).toContain('📦 <b>Kirim ke:</b> Ganang Bortin Satinto')
  })

  it('omits the whole block when there is no address snapshot (legacy order)', () => {
    const msg = buildOrderNotificationMessage(basePayload({ shippingAddress: null }))
    expect(msg).not.toContain('Kirim ke')
    expect(msg).not.toContain('📍')
    expect(msg).toContain('💰 <b>Subtotal: Rp 750.000</b>')
  })

  it('collapses embedded newlines so the layout cannot break', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({
        shippingAddress: { ...ADDRESS_SNAPSHOT, address_line: 'Jl. A\nRT 1\r\nRW 2', postal_code: '' },
      })
    )
    expect(msg).toContain('📍 Jl. A RT 1 RW 2')
  })

  it('HTML-escapes recipient and address fields', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({
        shippingAddress: {
          ...ADDRESS_SNAPSHOT,
          recipient_name: 'A&B <admin>',
          label: null,
          phone: '0812',
          address_line: 'Jl. <x> & "Co"',
          postal_code: '',
        },
      })
    )
    expect(msg).toContain('Kirim ke:</b> A&amp;B &lt;admin&gt; · 0812')
    expect(msg).toContain('📍 Jl. &lt;x&gt; &amp; "Co"')
  })

  it('keeps the money lines unchanged when the block is present', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingAddress: ADDRESS_SNAPSHOT, shippingCourier: 'jne', shippingService: 'Regular', shippingCost: 45000 })
    )
    expect(msg).toContain('Ongkir: Rp 45.000</b> (jne — Regular)')
    expect(msg).toContain('💰 <b>Total: Rp 795.000</b>')
  })
})

describe('buildOrderNotificationMessage — pickup block (#104)', () => {
  it('names the pickup location instead of an address', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({
        shippingCourier: PICKUP_COURIER_CODE,
        shippingCost: 0,
        pickupLocation: { name: 'Agroastery Roastery', address: 'Jl. Industri No.1, Jakarta 13910' },
      })
    )
    expect(msg).toContain('📦 <b>Ambil Sendiri:</b> Agroastery Roastery')
    expect(msg).toContain('📍 Jl. Industri No.1, Jakarta 13910')
    // The bare method marker would be a duplicate now.
    expect(msg.split('Ambil Sendiri').length - 1).toBe(1)
    expect(msg).toContain('💰 <b>Total: Rp 750.000</b>')
  })

  it('renders the location name alone when the origin has no address', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({
        shippingCourier: PICKUP_COURIER_CODE,
        shippingCost: 0,
        pickupLocation: { name: 'Agroastery Roastery', address: null },
      })
    )
    expect(msg).toContain('📦 <b>Ambil Sendiri:</b> Agroastery Roastery')
    expect(msg).not.toContain('📍')
  })

  it('keeps the bare method marker when the origin lookup returned nothing', () => {
    const msg = buildOrderNotificationMessage(
      basePayload({ shippingCourier: PICKUP_COURIER_CODE, shippingCost: 0, pickupLocation: null })
    )
    expect(msg).toContain('📦 <b>Ambil Sendiri</b>')
    expect(msg).not.toContain('undefined')
  })
})

describe('buildOrderNotificationMessage — agr-ops deep link (#104)', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('links to the order UUID on the ops dashboard', () => {
    vi.stubEnv('OPS_BASE_URL', '')
    const msg = buildOrderNotificationMessage(basePayload())
    expect(msg).toContain(
      '🔗 <b>Buka di agr-ops:</b> https://ops.agroastery.com/dashboard/orders/11111111-1111-1111-1111-111111111111'
    )
  })

  it('omits the link line when the order id is empty', () => {
    expect(buildOrderNotificationMessage(basePayload({ orderId: '' }))).not.toContain('Buka di agr-ops')
    expect(buildOrderNotificationMessage(basePayload({ orderId: '   ' }))).not.toContain('Buka di agr-ops')
  })

  it('honours OPS_BASE_URL and strips trailing slashes', () => {
    vi.stubEnv('OPS_BASE_URL', 'https://ops-staging.example.com///')
    const msg = buildOrderNotificationMessage(basePayload())
    expect(msg).toContain('https://ops-staging.example.com/dashboard/orders/11111111-1111-1111-1111-111111111111')
    expect(msg).not.toContain('///dashboard')
  })

  it('falls back to the production origin when OPS_BASE_URL is blank', () => {
    vi.stubEnv('OPS_BASE_URL', '   ')
    expect(buildOpsOrderUrl('abc')).toBe('https://ops.agroastery.com/dashboard/orders/abc')
  })

  it('buildOpsOrderUrl returns null without an id', () => {
    expect(buildOpsOrderUrl('')).toBeNull()
    expect(buildOpsOrderUrl(null)).toBeNull()
    expect(buildOpsOrderUrl(undefined)).toBeNull()
  })
})

describe('buildOrderNotificationMessage — no empty labels for any courier branch (#104)', () => {
  const branches: [string, Partial<OrderNotificationPayload>][] = [
    ['biteship', { shippingCourier: 'sentralcargo', shippingService: 'Land', shippingCost: 122000, shippingAddress: ADDRESS_SNAPSHOT }],
    ['free', { shippingCourier: FREE_COURIER_CODE, shippingCost: 0, shippingAddress: ADDRESS_SNAPSHOT }],
    ['manual', { shippingCourier: MANUAL_COURIER_CODE, shippingAddress: ADDRESS_SNAPSHOT }],
    ['pickup', { shippingCourier: PICKUP_COURIER_CODE, shippingCost: 0, pickupLocation: { name: 'Agroastery', address: 'Jl. X' } }],
    ['legacy', {}],
  ]

  for (const [branch, overrides] of branches) {
    it(`${branch}: never prints undefined/null and stays well under the 4096-char cap`, () => {
      const msg = buildOrderNotificationMessage(basePayload(overrides))
      expect(msg).not.toMatch(/undefined|\bnull\b/)
      expect(msg.length).toBeLessThan(4096)
    })
  }
})

describe('sendOrderNotification — Telegram request shape (#104)', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  function captureSend() {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 'test-token')
    vi.stubEnv('TELEGRAM_ORDER_GROUP_ID', 'test-group')
    vi.stubEnv('OPS_BASE_URL', '')
    vi.stubEnv('TELEGRAM_PRODUCTION_THREAD_ID', '')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => '' })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('adds the one-tap inline button and disables the login-wall link preview', async () => {
    const fetchMock = captureSend()

    await sendOrderNotification(basePayload())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.telegram.org/bottest-token/sendMessage')
    const body = JSON.parse(init.body)
    expect(body.chat_id).toBe('test-group')
    expect(body.parse_mode).toBe('HTML')
    expect(body.reply_markup).toEqual({
      inline_keyboard: [
        [
          {
            text: '🔗 Buka di agr-ops',
            url: 'https://ops.agroastery.com/dashboard/orders/11111111-1111-1111-1111-111111111111',
          },
        ],
      ],
    })
    expect(body.link_preview_options).toEqual({ is_disabled: true })
  })

  it('omits the inline button when the order id is empty', async () => {
    const fetchMock = captureSend()

    await sendOrderNotification(basePayload({ orderId: '' }))

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.reply_markup).toBeUndefined()
    expect(body.text).not.toContain('Buka di agr-ops')
  })
})
