/**
 * cart-persistence.spec.ts — issue #107
 *
 * The reported bug: quantities picked in the catalog reached the review page
 * but were lost on every return to the catalog (back button, "← Kembali ke
 * Katalog", "← Katalog", reload). The fix persists client-scoped sessionStorage
 * keys continuously from CatalogView and restores them on mount.
 *
 *   □ add 2 products → review → back to catalog → sticky cart intact
 *   □ re-enter review → both rows present with fresh quantities
 *   □ stale-snapshot guard: qty change after return is reflected in review
 *   □ hard reload of /portal keeps the cart
 *   □ order confirmation clears the cart for the next order
 *   □ per-line "Hapus" on review (#112) persists back to the catalog
 *
 * Requires .env.e2e + seeded staging (auth.setup via storageState);
 * runs in the `portal` project.
 */

import { test, expect, type Page, type Locator } from '@playwright/test'
import { mockBiteshipLocation, mockBiteshipRates } from '../helpers/biteship'

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Qty input inside the Nth product card (handles flat + variant chips). */
function cardQtyInput(card: Locator): Locator {
  return card.locator('input[data-testid^="qty-input-"]').first()
}

/**
 * Adds the first card's minimum quantity (placeholder "Min N", default 1).
 * Returns the line testid + quantity used.
 */
async function addFirstLineOfCard(page: Page, cardIndex: number) {
  const cards = page.locator('[data-testid^="product-card-"]')
  await cards.first().waitFor()
  const card = cards.nth(cardIndex)
  const input = cardQtyInput(card)
  await input.waitFor()
  const placeholder = (await input.getAttribute('placeholder')) ?? 'Min 1'
  const minQty = Math.max(1, parseInt(placeholder.replace(/\D/g, ''), 10) || 1)
  await input.fill(String(minQty))
  const testId = (await input.getAttribute('data-testid'))!
  return { lineId: testId.replace('qty-input-', ''), qty: minQty }
}

async function stickyText(page: Page): Promise<string> {
  const sticky = page.getByTestId('sticky-cart')
  await expect(sticky).toBeVisible()
  return (await sticky.innerText()).trim()
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test.describe('Cart persistence across catalog/review navigation (#107)', () => {
  test('cart survives review → back-to-catalog and re-entering review', async ({ page }) => {
    await page.goto('/portal')

    const a = await addFirstLineOfCard(page, 0)
    const b = await addFirstLineOfCard(page, 1)
    const stickyBefore = await stickyText(page)

    // Review shows both lines
    await page.getByTestId('review-order-button').click()
    await expect(page).toHaveURL('/portal/order/review')
    await expect(page.getByTestId(`order-item-${a.lineId}`)).toBeVisible()
    await expect(page.getByTestId(`order-item-${b.lineId}`)).toBeVisible()

    // Back to catalog — the reported bug: everything vanished here
    await page.getByTestId('back-to-catalog-button').click()
    await expect(page).toHaveURL('/portal')
    const stickyAfterBack = await stickyText(page)
    expect(stickyAfterBack).toBe(stickyBefore)

    // Re-enter review — same two rows, no re-entry needed
    await page.getByTestId('review-order-button').click()
    await expect(page).toHaveURL('/portal/order/review')
    await expect(page.getByTestId(`order-item-${a.lineId}`)).toBeVisible()
    await expect(page.getByTestId(`order-item-${b.lineId}`)).toBeVisible()
  })

  test('review reflects the NEW quantity after returning to the catalog (stale-snapshot guard)', async ({ page }) => {
    await page.goto('/portal')

    const a = await addFirstLineOfCard(page, 0)
    await page.getByTestId('review-order-button').click()
    await expect(page.getByTestId(`order-item-${a.lineId}`)).toBeVisible()

    await page.getByTestId('back-to-catalog-button').click()
    await expect(page.getByTestId('sticky-cart')).toBeVisible()

    // Bump the restored qty by one and re-open review
    const bumped = a.qty + 1
    await page.getByTestId(`qty-input-${a.lineId}`).fill(String(bumped))
    await page.getByTestId('review-order-button').click()
    await expect(page).toHaveURL('/portal/order/review')

    const row = page.getByTestId(`order-item-${a.lineId}`)
    await expect(row).toBeVisible()
    // The quantity paragraph ("N kg × Rp …" / "N <label> × …") must show the NEW qty.
    await expect(row.locator('p').nth(1)).toContainText(new RegExp(`^${bumped}\\b`))
  })

  test('hard reload of /portal restores the in-progress cart', async ({ page }) => {
    await page.goto('/portal')
    const a = await addFirstLineOfCard(page, 0)
    const stickyBefore = await stickyText(page)

    await page.reload()
    await expect(page).toHaveURL('/portal')
    const stickyAfterReload = await stickyText(page)
    expect(stickyAfterReload).toBe(stickyBefore)
    await expect(page.getByTestId(`qty-input-${a.lineId}`)).toHaveValue(String(a.qty))

    // Review can be reached again after the reload
    await page.getByTestId('review-order-button').click()
    await expect(page.getByTestId(`order-item-${a.lineId}`)).toBeVisible()
  })

  test('nav link "← Katalog" also returns to an intact cart', async ({ page }) => {
    await page.goto('/portal')
    await addFirstLineOfCard(page, 0)
    const stickyBefore = await stickyText(page)

    await page.getByTestId('review-order-button').click()
    await page.getByTestId('back-to-catalog-link').click()
    await expect(page).toHaveURL('/portal')
    expect(await stickyText(page)).toBe(stickyBefore)
  })

  test('per-line Hapus on review persists back to the catalog — no resurrection (#112)', async ({ page }) => {
    await page.goto('/portal')

    const a = await addFirstLineOfCard(page, 0)
    const b = await addFirstLineOfCard(page, 1)

    await page.getByTestId('review-order-button').click()
    await expect(page).toHaveURL('/portal/order/review')
    await expect(page.getByTestId(`order-item-${b.lineId}`)).toBeVisible()

    await page.getByTestId(`remove-item-${b.lineId}`).click()
    await expect(page.getByTestId(`order-item-${b.lineId}`)).toBeHidden()

    // The trap: deleting only the review snapshot resurrects the row here,
    // because CatalogView restores from `cart-quantities:<clientId>`.
    await page.getByTestId('back-to-catalog-button').click()
    await expect(page).toHaveURL('/portal')
    await expect(page.getByTestId(`qty-input-${a.lineId}`)).toHaveValue(String(a.qty))
    await expect(page.getByTestId(`qty-input-${b.lineId}`)).toHaveValue('')
    // Sticky cart counts only the surviving line's quantity.
    await expect(page.getByTestId('sticky-cart')).toContainText(`${a.qty} item dipilih`)

    // And re-entering review shows exactly one row.
    await page.getByTestId('review-order-button').click()
    await expect(page.getByTestId(`order-item-${a.lineId}`)).toBeVisible()
    await expect(page.getByTestId(`order-item-${b.lineId}`)).toBeHidden()
  })

  test('completing an order clears the persisted cart', async ({ page }) => {
    await mockBiteshipLocation(page)
    await mockBiteshipRates(page, [
      { courier_code: 'jne', courier_name: 'JNE', courier_service_code: 'REG', courier_service_name: 'Reguler', duration: '2-3 hari', price: 12000 },
    ])

    await page.goto('/portal')
    await addFirstLineOfCard(page, 0)

    await page.getByTestId('review-order-button').click()
    const courier = page.getByTestId('courier-option-jne')
    await expect(courier).toBeVisible()
    await courier.click()
    await page.getByTestId('confirm-order-button').click()
    await expect(page).toHaveURL(/\/portal\/order\/confirmation/, { timeout: 15_000 })
    const orderNumber = await page.getByTestId('order-number').textContent()
    expect(orderNumber).toMatch(/AGR-/)

    // Back to catalog — the ordered cart must NOT resurrect
    await page.goto('/portal')
    await expect(page.getByTestId('sticky-cart')).not.toBeVisible()

    // Storage keys for this client are gone
    const scoped = await page.evaluate(() =>
      Object.keys(sessionStorage).filter((k) => k.startsWith('cart:') || k.startsWith('cart-quantities:'))
    )
    expect(scoped).toHaveLength(0)

    // Cleanup: delete the test order this spec created
    const orderId = new URL(page.url()).searchParams.get('id')
    if (orderId) {
      const { createClient } = await import('@supabase/supabase-js')
      const supabase = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { auth: { persistSession: false } }
      )
      await supabase.from('order_items').delete().eq('order_id', orderId)
      await supabase.from('notification_logs').delete().eq('order_id', orderId)
      await supabase.from('orders').delete().eq('order_id', orderId)
    }
  })
})
