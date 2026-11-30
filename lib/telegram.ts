import { createClient } from '@/lib/supabase/server'
import {
  PICKUP_COURIER_CODE,
  FREE_COURIER_CODE,
  MANUAL_COURIER_CODE,
  type ShippingAddressSnapshot,
} from '@/lib/shipping'

type NotificationItem = {
  name: string
  /** #90: size chip snapshot; admins pack by line, so the size must be in
   *  the notification ("Toraja Sapan · 1kg × 5"), not just the product. */
  label?: string | null
  quantity: number
  unitPrice: number
}

/**
 * Pickup orders carry no `shipping_address` snapshot (agr-ops migration 029
 * keeps it NULL on purpose), so the origin location is passed instead. Only
 * the fields staff read on the message are required.
 */
export type PickupLocationSummary = {
  name: string
  address?: string | null
}

export type OrderNotificationPayload = {
  orderId: string
  orderNumber: string
  clientName: string
  companyName?: string
  items: NotificationItem[]
  totalAmount: number
  shippingCost?: number
  /** Courier CODE for free/manual/pickup; courier display name for biteship.
   *  The builder branches on the codes — passing `'Gratis'` / `'Manual
   *  (admin)'` here silently disables those branches (fixed in #104). */
  shippingCourier?: string
  shippingService?: string
  createdAt: Date
  /** The exact snapshot written to `orders.shipping_address` — never text
   *  typed by the browser (createOrder passes the resolved value). */
  shippingAddress?: ShippingAddressSnapshot | null
  /** Provided for pickup orders only; presence is what selects the
   *  "Ambil Sendiri" block, so the builder never has to infer the method
   *  from a courier label. */
  pickupLocation?: PickupLocationSummary | null
}

function formatIDR(amount: number): string {
  return `Rp ${amount.toLocaleString('id-ID')}`
}

function formatWIB(date: Date): string {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

// In-memory dedupe: max 1 alert per alertType per hour (per Next.js worker)
// Railway workers are single-threaded, so module-level Map is safe.
const alertDedupe = new Map<string, number>()
const ALERT_TTL_MS = 60 * 60 * 1000 // 1 hour

export type AlertType = 'order_create_failed' | 'telegram_notification_failed' | 'biteship_rates_failed'

function shouldSendAlert(alertType: AlertType): boolean {
  const now = Date.now()
  const lastSent = alertDedupe.get(alertType)
  if (lastSent && now - lastSent < ALERT_TTL_MS) {
    return false
  }
  alertDedupe.set(alertType, now)
  return true
}

export async function sendTelegramAlert(alertType: AlertType, detail: string): Promise<void> {
  if (!shouldSendAlert(alertType)) return

  const botToken = process.env.TELEGRAM_BOT_TOKEN
  const alertChatId = process.env.TELEGRAM_ALERT_CHAT_ID

  if (!botToken || !alertChatId) {
    console.warn('[Alert] TELEGRAM_BOT_TOKEN or TELEGRAM_ALERT_CHAT_ID not set — alert dropped')
    return
  }

  const alertEmoji: Record<AlertType, string> = {
    order_create_failed: '🚨',
    telegram_notification_failed: '⚠️',
    biteship_rates_failed: '📡',
  }
  const emoji = alertEmoji[alertType]
  const lines = [
    `${emoji} <b>Agroastery Alert</b>`,
    ``,
    `<b>Type:</b> ${alertType.replace(/_/g, ' ')}`,
    `<b>Time:</b> ${formatWIB(new Date())} WIB`,
    ``,
    `<b>Detail:</b> ${detail}`,
  ]

  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: alertChatId, text: lines.join('\n'), parse_mode: 'HTML' }),
    })
    if (!res.ok) {
      console.error(`[Alert] Telegram API error ${res.status} when sending alert: ${alertType}`)
    }
  } catch (err) {
    console.error(`[Alert] Failed to send alert ${alertType}:`, err)
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Ops dashboard origin. Server-only: nothing client-side needs it, so it is
 *  deliberately not `NEXT_PUBLIC_*`. */
const DEFAULT_OPS_BASE_URL = 'https://ops.agroastery.com'

/**
 * One-tap deep link into the agr-ops order detail page. The route resolves by
 * order UUID (`/dashboard/orders/[id]`) and the ops middleware bounces a
 * logged-out tap to `/login?next=<path>`, so the link is safe in the group.
 *
 * Returns null when there is no order id: a link to `/dashboard/orders/`
 * would silently land on the orders list instead of an order.
 */
export function buildOpsOrderUrl(
  orderId: string | null | undefined,
  baseUrl: string | null | undefined = process.env.OPS_BASE_URL
): string | null {
  const id = (orderId ?? '').trim()
  if (!id) return null
  const base = (baseUrl ?? '').trim() || DEFAULT_OPS_BASE_URL
  return `${base.replace(/\/+$/, '')}/dashboard/orders/${encodeURIComponent(id)}`
}

/**
 * Snapshot fields are free-form (addresses come back as long geocoded
 * strings). Collapse embedded newlines/tabs and space runs so a multi-line
 * address can never break the message layout.
 */
function cleanText(value: string | null | undefined): string {
  return (value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
}

/**
 * Address block for the new-order message.
 *
 * Source law: only the server-resolved snapshot (`orders.shipping_address`,
 * the same object handed to `create_order_and_items`) or the pickup origin
 * from `getPickupLocation()`. Never client-supplied text.
 *
 * Returns [] when neither is available (legacy/manual order without an
 * address), so the rest of the message keeps its shape.
 */
function buildLocationLines(payload: OrderNotificationPayload): string[] {
  const pickupName = cleanText(payload.pickupLocation?.name)
  if (pickupName) {
    const pickupAddress = cleanText(payload.pickupLocation?.address)
    return [
      `📦 <b>Ambil Sendiri:</b> ${escapeHtml(pickupName)}`,
      ...(pickupAddress ? [`📍 ${escapeHtml(pickupAddress)}`] : []),
    ]
  }

  const address = payload.shippingAddress
  if (!address) return []

  const recipient =
    cleanText(address.recipient_name) || cleanText(address.label) || cleanText(payload.clientName)
  const phone = cleanText(address.phone)
  const addressLine = cleanText(address.address_line)
  const postalCode = cleanText(address.postal_code)
  const label = cleanText(address.label)
  // Live snapshots often repeat the recipient as the branch label ("KERTAS
  // KERJA"); only a label that adds information is worth a prefix.
  const branch = label && label.toLowerCase() !== recipient.toLowerCase() ? label : ''

  if (!recipient && !phone && !addressLine && !postalCode && !branch) return []

  // Live address lines already end with the postal code ("… Jawa Tengah
  // 50123"), so appending it blindly would print it twice.
  let detail = addressLine
  if (postalCode && !detail.includes(postalCode)) {
    detail = detail ? `${detail}, ${postalCode}` : postalCode
  }
  const body = branch ? (detail ? `${branch} — ${detail}` : branch) : detail

  const header = recipient
    ? `📦 <b>Kirim ke:</b> ${escapeHtml(recipient)}${phone ? ` · ${escapeHtml(phone)}` : ''}`
    : phone
      ? `📦 <b>Kirim ke:</b> ${escapeHtml(phone)}`
      : ''

  return [...(header ? [header] : []), ...(body ? [`📍 ${escapeHtml(body)}`] : [])]
}

// Pure message builder — exported for unit testing (lib/telegram.test.ts).
export function buildOrderNotificationMessage(payload: OrderNotificationPayload): string {
  const { orderNumber, clientName, companyName, items, totalAmount, shippingCost, shippingCourier, shippingService, createdAt } = payload

  const itemLines = items
    .map((i) => `  • ${escapeHtml(i.name)}${i.label ? ` · ${escapeHtml(i.label)}` : ''} × ${i.quantity} @ ${formatIDR(i.unitPrice)}`)
    .join('\n')

  // Cafe name is what admins recognize the client by; person name is secondary.
  // Guard against placeholder company_name values (empty/whitespace, '-' or duplicates of the client name).
  const company = companyName?.trim() ?? ''
  const placeholderCompany = !company || company === '-' || company === clientName.trim()
  const clientLine = placeholderCompany
    ? `👤 <b>Klien:</b> ${escapeHtml(clientName)}`
    : `👤 <b>Klien:</b> ${escapeHtml(company)} (${escapeHtml(clientName)})`

  const locationLines = buildLocationLines(payload)

  const lines = [
    `🛒 <b>Pesanan Baru — ${escapeHtml(orderNumber)}</b>`,
    ``,
    clientLine,
    `📅 <b>Waktu:</b> ${formatWIB(createdAt)} WIB`,
    ``,
    `<b>Item:</b>`,
    itemLines,
    ``,
    ...(locationLines.length > 0 ? [...locationLines, ``] : []),
    `💰 <b>Subtotal: ${formatIDR(totalAmount)}</b>`,
  ]

  // Shipping line — always show method, conditionally show cost
  if (shippingCourier === PICKUP_COURIER_CODE) {
    // The "Ambil Sendiri" block above already names the location; keep a bare
    // marker only when the origin lookup gave us nothing to show.
    if (locationLines.length === 0) lines.push(`📦 <b>Ambil Sendiri</b>`)
  } else if (shippingCourier === FREE_COURIER_CODE) {
    lines.push(`🚚 <b>Pengiriman: Gratis</b>`)
  } else if (shippingCourier === MANUAL_COURIER_CODE) {
    lines.push(`🚚 <b>Pengiriman: Manual (admin)</b>`)
  } else if (shippingCourier && shippingCost != null) {
    lines.push(`🚚 <b>Ongkir: ${formatIDR(shippingCost)}</b> ${shippingService ? `(${escapeHtml(shippingCourier)} — ${escapeHtml(shippingService)})` : `(${escapeHtml(shippingCourier)})`}`)
  }

  // Total line
  lines.push(``)
  if (shippingCourier === PICKUP_COURIER_CODE || shippingCourier === FREE_COURIER_CODE) {
    lines.push(`💰 <b>Total: ${formatIDR(totalAmount)}</b>`)
  } else if (shippingCourier === MANUAL_COURIER_CODE) {
    // The subtotal is already printed above the shipping line; repeating it
    // here made the block read "Subtotal / Subtotal / Total".
    lines.push(`💰 <b>Total: ${formatIDR(totalAmount)}</b> (ongkir belum dihitung)`)
  } else if (shippingCost != null) {
    lines.push(`💰 <b>Total: ${formatIDR(totalAmount + shippingCost)}</b>`)
  } else {
    lines.push(`💰 <b>Total: ${formatIDR(totalAmount)}</b>`)
  }

  // Staff deep link, kept as a plain URL (forwardable / searchable) in
  // addition to the inline button added by sendOrderNotification.
  const opsUrl = buildOpsOrderUrl(payload.orderId)
  if (opsUrl) {
    lines.push(`🔗 <b>Buka di agr-ops:</b> ${opsUrl}`)
  }

  return lines.join('\n')
}

export async function sendOrderNotification(payload: OrderNotificationPayload): Promise<void> {
  const { orderId, orderNumber } = payload
  try {
    const message = buildOrderNotificationMessage(payload)
    const opsUrl = buildOpsOrderUrl(orderId)

    const botToken = process.env.TELEGRAM_BOT_TOKEN
    const groupId = process.env.TELEGRAM_ORDER_GROUP_ID
    const threadId = process.env.TELEGRAM_PRODUCTION_THREAD_ID
    const supabase = await createClient()

    if (!botToken || !groupId) {
      console.warn('[Telegram] Missing TELEGRAM_BOT_TOKEN or TELEGRAM_ORDER_GROUP_ID')
      try {
        await supabase.from('notification_logs').insert({
          order_id: orderId,
          order_number: orderNumber,
          channel: 'telegram',
          status: 'failed',
          error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_ORDER_GROUP_ID',
        })
      } catch (logErr) {
        console.error('[Telegram] Failed to log missing config:', logErr)
      }
      return
    }

    let status: 'sent' | 'failed' = 'sent'
    let error: string | null = null

    try {
      const res = await fetch(
        `https://api.telegram.org/bot${botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: groupId,
            text: message,
            parse_mode: 'HTML',
            ...(threadId ? { message_thread_id: threadId } : {}),
            // One tap on mobile; the plain URL in the text stays for
            // forwarding and search. Skipped when there is no order id.
            ...(opsUrl
              ? { reply_markup: { inline_keyboard: [[{ text: '🔗 Buka di agr-ops', url: opsUrl }]] } }
              : {}),
            // The link points at the ops dashboard, where a logged-out tap
            // renders the login page — a big unusable preview card.
            link_preview_options: { is_disabled: true },
          }),
        }
      )

      if (!res.ok) {
        const body = await res.text()
        throw new Error(`Telegram API error ${res.status}: ${body}`)
      }
    } catch (err) {
      status = 'failed'
      error = err instanceof Error ? err.message : String(err)
      console.error('[Telegram] Notification failed:', err)
    } finally {
      try {
        await supabase.from('notification_logs').insert({
          order_id: orderId,
          order_number: orderNumber,
          channel: 'telegram',
          status,
          error,
        })
      } catch (logErr) {
        console.error('[Telegram] Failed to log notification:', logErr)
      }
    }
  } catch (err) {
    console.error('[Telegram] Unexpected error in sendOrderNotification:', err)
  }
}
