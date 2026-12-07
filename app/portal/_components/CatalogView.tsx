'use client'

import { useState, useEffect, useReducer, useRef } from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { CatalogProduct } from '@/lib/catalog'
import { linesOf } from '@/lib/variantResolver'
import { deriveCart, type CartItem } from '@/lib/cart'
import {
  LEGACY_CART_KEY,
  persistCart,
  readStoredQuantities,
} from '@/lib/cartStorage'
import { trackReorderFromReminder } from '@/lib/analytics/gtag'
import { stripSrcParamFromUrl } from '@/lib/analytics/reminder-src'
import ProductCard from './ProductCard'
import StickyCart from './StickyCart'
import { formatIDR } from '@/lib/payment'
import LogoutButton from './LogoutButton'

export type { CartItem }

type ReorderItem = {
  product_name: string
  unit_price: number
  quantity: number
  // #90: variant snapshot; null on pre-migration orders (legacy fallback)
  product_id?: string | null
  variant_id?: string | null
  variant_label?: string | null
}

type ReorderState = {
  reorderUnavailableCount: number
  reorderSuccessCount: number
  isReorderLoading: boolean
}

type ReorderAction = { type: 'RESET' } | { type: 'SET_LOADING'; payload: boolean }
  | { type: 'SET_RESULTS'; payload: { unavailableCount: number; successCount: number; quantities: Record<string, number> } }

function reorderReducer(state: ReorderState, action: ReorderAction): ReorderState {
  switch (action.type) {
    case 'RESET':
      return { reorderUnavailableCount: 0, reorderSuccessCount: 0, isReorderLoading: true }
    case 'SET_LOADING':
      return { ...state, isReorderLoading: action.payload }
    case 'SET_RESULTS':
      return {
        ...state,
        isReorderLoading: false,
        reorderUnavailableCount: action.payload.unavailableCount,
        reorderSuccessCount: action.payload.successCount,
      }
    default:
      return state
  }
}

type Client = {
  id: string
  name: string
  company_name: string
}

type Props = {
  client: Client
  email: string
  catalog: CatalogProduct[]
  reorderOrderId?: string
  /** True when the session arrived via a WhatsApp stock-reminder link (`?src=reminder`). */
  fromReminder?: boolean
  credit?: { hasCredit: boolean; balance: number } | null
}

function getGreeting(): string {
  const hour = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: 'numeric',
    hour12: false,
  }).format(new Date())
  const h = parseInt(hour, 10)
  if (h >= 5 && h < 11) return 'Selamat pagi'
  if (h >= 11 && h < 15) return 'Selamat siang'
  if (h >= 15 && h < 19) return 'Selamat sore'
  return 'Selamat malam'
}

export default function CatalogView({ client, email, catalog, reorderOrderId, fromReminder, credit }: Props) {
  const [quantities, setQuantities] = useState<Record<string, number>>({})
  const [tab, setTab] = useState<'mine' | 'other'>('mine')
  const [reorderState, dispatch] = useReducer(reorderReducer, {
    reorderUnavailableCount: 0,
    reorderSuccessCount: 0,
    isReorderLoading: false,
  })
  // Guarantees the reminder attribution event fires exactly once per order
  // even if the pre-fill effect re-runs (e.g. catalog reference changes).
  const reminderTrackedForRef = useRef<string | null>(null)

  // #107: gates the persist effect — writing `{}` before the mount restore has
  // read storage would wipe the saved cart. State (not a ref) so the persist
  // effect never runs in the same commit as the pre-restore `quantities={}`;
  // flips true once the restore decision completes (including the
  // reorder-skip path).
  const [cartHydrated, setCartHydrated] = useState(false)

  // src=reminder is attribution-only: once SSR has read it, remove it from the
  // address bar so shared/bookmarked links don't carry stale attribution.
  useEffect(() => {
    if (fromReminder) stripSrcParamFromUrl()
  }, [fromReminder])

  // #107: restore the in-progress cart on mount (effect, not a useState
  // initializer — the server HTML renders an empty cart, so reading storage
  // during the first render would cause a hydration mismatch). Declared before
  // the reorder effect so its pre-paint read never resolves after the async
  // reorder fetch and clobbers the pre-fill.
  useEffect(() => {
    if (typeof window === 'undefined') return
    // One-time migration: drop the legacy unscoped key so old snapshots
    // don't linger next to the client-scoped ones.
    try {
      window.sessionStorage.removeItem(LEGACY_CART_KEY)
    } catch {
      // best-effort
    }
    const clientId = client.id
    // Reorder pre-fill is explicit user intent and REPLACES the cart —
    // skip the restore entirely so it can't win the race against the
    // async reorder fetch.
    const skipRestore = Boolean(reorderOrderId)
    // Applied in a microtask (not synchronously in the effect body): the
    // persist effect is gated on cartHydrated, so no write can precede the
    // read; the microtask flushes before paint, so users never see the gap.
    void Promise.resolve().then(() => {
      const restored = skipRestore ? null : readStoredQuantities(window.sessionStorage, clientId)
      if (restored && Object.keys(restored).length > 0) {
        setQuantities(restored)
      }
      setCartHydrated(true)
    })
  }, [client.id, reorderOrderId])

  // Handle reorder from history — reset when reorderOrderId changes
  useEffect(() => {
    if (!reorderOrderId) return

    // Reset previous state before fetching new reorder (batched via useReducer to avoid cascading renders)
    dispatch({ type: 'RESET' })
    reminderTrackedForRef.current = null

    fetch(`/api/reorders/${reorderOrderId}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error || !data.items) {
          dispatch({ type: 'SET_LOADING', payload: false })
          return
        }

        const catalogMap = new Map(
          catalog.map((p) => [p.name.toLowerCase(), p])
        )
        const catalogById = new Map(catalog.map((p) => [p.id, p]))
        const unavailable: string[] = []
        const newQuantities: Record<string, number> = {}

        for (const item of data.items as ReorderItem[]) {
          const product =
            (item.product_id ? catalogById.get(item.product_id) : undefined) ??
            catalogMap.get(item.product_name.toLowerCase())
          if (!product) {
            unavailable.push(item.product_name)
            continue
          }
          // #90: variant rows re-cart by variant_id; legacy rows (variant_id
          // null, pre-migration) fall back to the product's default chip —
          // the cliff line first, else the smallest size (resolver sort).
          const lines = linesOf(product)
          const line = item.variant_id
            ? lines.find((l) => l.variantId === item.variant_id)
            : lines[0]
          if (!line || item.quantity < line.minQty) {
            unavailable.push(item.variant_label ? `${item.product_name} · ${item.variant_label}` : item.product_name)
            continue
          }
          newQuantities[line.lineId] = item.quantity
        }

        setQuantities(newQuantities)
        const successCount = Object.keys(newQuantities).length
        dispatch({ type: 'SET_RESULTS', payload: { unavailableCount: unavailable.length, successCount, quantities: newQuantities } })

        // Attribution: reminder-origin pre-fill succeeded — fire once per order.
        if (fromReminder && successCount > 0 && reminderTrackedForRef.current !== reorderOrderId) {
          reminderTrackedForRef.current = reorderOrderId
          trackReorderFromReminder({
            orderId: reorderOrderId,
            itemsAdded: successCount,
            itemsUnavailable: unavailable.length,
          })
        }
      })
      .catch(() => {
        // Silently fail — user can still browse catalog normally
      })
      .finally(() => {
        dispatch({ type: 'SET_LOADING', payload: false })
      })
  }, [reorderOrderId, catalog, fromReminder])

  const myProducts = catalog.filter((p) => p.isClientAssigned)
  const otherProducts = catalog.filter((p) => !p.isClientAssigned)
  const showTabs = myProducts.length > 0 && otherProducts.length > 0
  const displayedProducts = showTabs ? (tab === 'mine' ? myProducts : otherProducts) : catalog

  const handleQuantityChange = (lineId: string, qty: number) => {
    setQuantities((prev) => ({ ...prev, [lineId]: qty }))
  }

  // #90: the cart holds ORDER LINES, not products — a variant-mode product
  // can contribute several rows (1kg × 5 and 200g × 10 side by side).
  // deriveCart is also what the persist effect writes, so the stored snapshot
  // always equals exactly what the catalog renders (catalog/review parity).
  const cart: CartItem[] = deriveCart(catalog, quantities)

  // #107: persist continuously (both client-scoped keys) so navigating away —
  // back from review, reload, Riwayat/Kredit, OAuth round-trips — never loses
  // the in-progress cart, and the review page always reads a FRESH snapshot.
  useEffect(() => {
    if (typeof window === 'undefined') return
    // Clobber guard: the first mount commit runs with quantities={} before
    // the restore effect's state lands; writing then would wipe the saved cart.
    if (!cartHydrated) return
    persistCart(window.sessionStorage, client.id, quantities, deriveCart(catalog, quantities))
  }, [quantities, catalog, client.id, cartHydrated])

  const greeting = getGreeting()

  return (
    <>
      <div className="min-h-screen bg-brand-black pb-36">
        {/* Nav */}
        <nav className="sticky top-0 z-40 bg-brand-black border-b border-[rgba(245,235,201,0.25)] px-4 py-4">
          <div className="max-w-2xl mx-auto flex items-center justify-between">
            <Image
              src="/agroastery-logo.svg"
              alt="Agroastery"
              width={120}
              height={19}
            />
            <div className="flex items-center gap-4">
              {credit && (
                <Link
                  href="/portal/credits"
                  className="text-brand-parchment text-sm hover:text-brand-crema transition-colors"
                  data-testid="credits-nav-link"
                >
                  Kredit
                </Link>
              )}
              <Link
                href="/portal/orders"
                className="text-brand-parchment text-sm hover:text-brand-crema transition-colors"
                data-testid="orders-nav-link"
              >
                Riwayat Pesanan
              </Link>
              <LogoutButton />
            </div>
          </div>
        </nav>

        <div className="max-w-2xl mx-auto px-4 py-6 flex flex-col gap-6">
          {/* Reorder loading state */}
          {reorderState.isReorderLoading && (
            <div className="rounded-xl border border-brand-honey/50 bg-[rgba(245,235,201,0.06)] px-5 py-3 text-sm text-brand-parchment flex items-center gap-3">
              <span className="animate-spin inline-block w-4 h-4 border-2 border-brand-honey border-t-transparent rounded-full" />
              Memuat produk dari pesanan sebelumnya...
            </div>
          )}

          {/* Reorder success confirmation */}
          {!reorderState.isReorderLoading && reorderState.reorderSuccessCount > 0 && (
            <div
              className="rounded-xl border border-green-500/50 bg-green-500/10 px-5 py-3 text-sm text-green-400 flex items-center gap-3"
              data-testid="reorder-success-toast"
            >
              <span>✓</span>
              {reorderState.reorderSuccessCount} item dari pesanan sebelumnya telah ditambahkan ke keranjang.
            </div>
          )}

          {/* Welcome banner */}
          {reorderState.reorderUnavailableCount > 0 && (
            <div className="rounded-xl border border-brand-honey/50 bg-[rgba(245,235,201,0.06)] px-5 py-3 text-sm text-brand-parchment">
              {reorderState.reorderUnavailableCount} produk tidak lagi tersedia dan tidak ditambahkan ke keranjang.
            </div>
          )}
          <div className="rounded-xl border border-[rgba(245,235,201,0.25)] bg-brand-midnight px-5 py-4">
            <p className="text-brand-parchment text-sm">{greeting},</p>
            <p className="text-brand-crema font-semibold text-lg mt-0.5">
              {client.name}
            </p>
            {client.company_name && (
              <p className="text-brand-parchment text-xs mt-0.5 opacity-70">
                {client.company_name}
              </p>
            )}
            <p className="text-brand-parchment text-sm mt-1" data-testid="signed-in-email">
              Masuk sebagai {email}
            </p>
          </div>

          {/* #411: balance card — renders only when the client has >=1
              ledger entry (decision 6); permanent once granted, even at 0. */}
          {credit && (
            <Link
              href="/portal/credits"
              className="rounded-xl border border-brand-honey/40 bg-[rgba(245,235,201,0.06)] px-5 py-4 flex items-center justify-between hover:bg-[rgba(245,235,201,0.1)] transition-colors"
              data-testid="credit-balance-card"
            >
              <div className="flex flex-col">
                <p className="text-brand-parchment text-xs uppercase tracking-wider">Saldo Credit</p>
                <p className="text-brand-honey font-semibold text-lg mt-0.5" data-testid="credit-balance-amount">
                  {formatIDR(credit.balance)}
                </p>
              </div>
              <span className="text-brand-parchment text-sm">Riwayat &rarr;</span>
            </Link>
          )}

          {/* Catalog */}
          {catalog.length === 0 ? (
            <div
              className="rounded-xl border border-[rgba(245,235,201,0.25)] bg-brand-midnight p-10 flex flex-col items-center gap-4 text-center"
              data-testid="empty-catalog"
            >
              <span className="text-4xl opacity-30">📦</span>
              <p className="text-brand-parchment text-sm">
                Belum ada produk yang tersedia untuk akun Anda.
              </p>
              <p className="text-brand-parchment text-xs opacity-60">
                Hubungi tim Agroastery untuk informasi lebih lanjut.
              </p>
            </div>
          ) : (
            <>
              {showTabs && (
                <div role="tablist" className="flex border-b border-[rgba(245,235,201,0.2)]">
                  <button
                    role="tab"
                    data-testid="tab-mine"
                    aria-selected={tab === 'mine'}
                    onClick={() => setTab('mine')}
                    className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
                      tab === 'mine'
                        ? 'border-brand-crema text-brand-crema'
                        : 'border-transparent text-brand-parchment opacity-60'
                    }`}
                  >
                    Produk Saya
                  </button>
                  <button
                    role="tab"
                    data-testid="tab-other"
                    aria-selected={tab === 'other'}
                    onClick={() => setTab('other')}
                    className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
                      tab === 'other'
                        ? 'border-brand-crema text-brand-crema'
                        : 'border-transparent text-brand-parchment opacity-60'
                    }`}
                  >
                    Produk Lainnya
                  </button>
                </div>
              )}
              {!showTabs && (
                <h2 className="text-brand-parchment text-sm uppercase tracking-widest">
                  Katalog Produk
                </h2>
              )}
              <div
                className="grid grid-cols-1 sm:grid-cols-2 gap-4"
                data-testid="product-grid"
              >
                {displayedProducts.map((product) => (
                  <ProductCard
                    key={product.id}
                    product={product}
                    quantities={quantities}
                    onQuantityChange={handleQuantityChange}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      <StickyCart cart={cart} />
    </>
  )
}
