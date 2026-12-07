import { useEffect, useState } from 'react'
import { Navigate, Outlet } from 'react-router-dom'
import { api } from '../../lib/api'
import { useAuthStore, type AuthUser } from '../../store/auth.store'

export function RequireAuth() {
  const { token, user, setAuth, logout } = useAuthStore()
  const [hydrating, setHydrating] = useState(Boolean(token && !user))

  useEffect(() => {
    if (!token || user) {
      setHydrating(false)
      return
    }

    let cancelled = false
    setHydrating(true)
    api
      .get<AuthUser>('/auth/me')
      .then((res) => {
        if (!cancelled) setAuth(res.data, token)
      })
      .catch(() => {
        if (!cancelled) logout()
      })
      .finally(() => {
        if (!cancelled) setHydrating(false)
      })

    return () => {
      cancelled = true
    }
  }, [token, user, setAuth, logout])

  if (!token) return <Navigate to="/login" replace />
  if (hydrating || !user) {
    return (
      <div className="flex h-screen items-center justify-center bg-gray-50 text-sm font-medium text-gray-500">
        Verificando sesión segura...
      </div>
    )
  }

  return <Outlet />
}
