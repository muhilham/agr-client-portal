'use server'

import { createClient } from '@/lib/supabase/server'
import { getActiveClientByEmail } from '@/lib/clients/active-client'

/**
 * #107: resolves the logged-in client id so the review page can read the
 * client-scoped cart snapshot (`cart:<clientId>`). Returns null for
 * unauthenticated / inactive accounts — the review page treats that as an
 * empty cart and redirects back to the catalog (auth is enforced by the
 * portal layout + this null path; no snapshot leaks across clients).
 */
export async function getCartClientId(): Promise<string | null> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user?.email) return null

  const client = await getActiveClientByEmail(user.email)
  return client?.id ?? null
}
