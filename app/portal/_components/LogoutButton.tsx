'use client'

import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { clearAllCartStorage } from '@/lib/cartStorage'

export default function LogoutButton() {
  const router = useRouter()

  const handleLogout = async () => {
    // #107: defense in depth alongside the client-scoped keys — clear all
    // cart sessionStorage so a subsequent login in this tab starts clean.
    if (typeof window !== 'undefined') clearAllCartStorage(window.sessionStorage)
    const supabase = createClient()
    await supabase.auth.signOut()
    router.push('/')
  }

  return (
    <button
      onClick={handleLogout}
      className="text-brand-parchment text-sm hover:text-brand-crema transition-colors"
      data-testid="logout-button"
    >
      Keluar
    </button>
  )
}
