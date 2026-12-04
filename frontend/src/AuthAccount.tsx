import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  AlertCircle, CheckCircle2, KeyRound, LogIn, LogOut, Store, UserPlus, Users,
} from 'lucide-react'
import type { AuthRole, AuthSession, AuthUser } from './api'
import {
  getJson, postJson, readAuthToken, writeAuthToken,
} from './api'
import styles from './AuthAccount.module.css'

type Mode = 'login' | 'register'
type AuthBackendStatus = {
  auth_backend: 'neon' | 'sqlite' | string
  detail?: string
}
type Props = {
  user: AuthUser | null
  authReady: boolean
  onSessionChange: (session: AuthSession | null) => void
}

const ROLE_OPTIONS: Array<{ value: AuthRole; label: string; hint: string }> = [
  { value: 'seeker', label: 'Strategy seeker', hint: 'Browse and follow strategies later' },
  { value: 'provider', label: 'Strategy provider', hint: 'Publish verified backtests later' },
  { value: 'both', label: 'Both roles', hint: 'Placeholder for the marketplace concept' },
]

function roleLabel(role: string): string {
  return ROLE_OPTIONS.find((item) => item.value === role)?.label ?? role
}

export default function AuthAccount({ user, authReady, onSessionChange }: Props) {
  const [mode, setMode] = useState<Mode>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [role, setRole] = useState<AuthRole>('seeker')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [profiles, setProfiles] = useState<AuthUser[]>([])
  const [profilesError, setProfilesError] = useState('')
  const [authStatus, setAuthStatus] = useState<AuthBackendStatus | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    getJson<AuthBackendStatus>('/auth/status', controller.signal)
      .then((value) => setAuthStatus(value))
      .catch(() => {
        if (!controller.signal.aborted) setAuthStatus(null)
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    getJson<AuthUser[]>('/auth/profiles', controller.signal)
      .then((rows) => {
        setProfiles(Array.isArray(rows) ? rows : [])
        setProfilesError('')
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setProfiles([])
        setProfilesError(err instanceof Error ? err.message : String(err))
      })
    return () => controller.abort()
  }, [user?.id])

  const usingNeon = authStatus?.auth_backend === 'neon'
  const storageLabel = usingNeon
    ? 'Neon Postgres (cloud)'
    : 'Local SQLite (c_data/auth.sqlite3)'
  const storageBanner = usingNeon
    ? 'Accounts are stored in Neon Postgres via DATABASE_URL. Backtests and runs stay on local SQLite.'
    : 'No DATABASE_URL configured — accounts use local SQLite. Set DATABASE_URL in .env to switch to Neon.'

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const path = mode === 'login' ? '/auth/login' : '/auth/register'
      const body = mode === 'login'
        ? { username, password }
        : { username, password, display_name: displayName || undefined, role }
      const session = await postJson<AuthSession>(path, body)
      if (!session?.token || !session.user) throw new Error('Unexpected auth response.')
      writeAuthToken(session.token)
      onSessionChange(session)
      setPassword('')
      setNotice(mode === 'login' ? 'Signed in.' : 'Account created and signed in.')
      setMode('login')
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function logout() {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (readAuthToken()) {
        try {
          await postJson<{ ok: boolean }>('/auth/logout', {}, { auth: true })
        } catch {
          /* Always clear local session even if the API is offline. */
        }
      }
      writeAuthToken(null)
      onSessionChange(null)
      setNotice('Signed out.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.root}>
      <header className="ds-page-header">
        <div>
          <h1>Account</h1>
          <p>
            Username and password scaffolding for the future strategy marketplace.
            Sales, swaps and subscriptions are not implemented yet.
          </p>
        </div>
        <span className={`ds-badge ${usingNeon ? 'ds-badge--positive' : 'ds-badge--info'}`}>
          <Store size={16} /> {usingNeon ? 'Neon cloud auth' : 'Local auth fallback'}
        </span>
      </header>

      <div className="ds-banner">
        {storageBanner} Storage: {storageLabel}.
      </div>

      {!authReady ? (
        <div className="ds-banner" role="status">Checking saved session…</div>
      ) : user ? (
        <section className="ds-panel">
          <div className="ds-panel__header">
            <div>
              <p className="ds-panel__eyebrow">Signed in</p>
              <h2>{user.display_name}</h2>
            </div>
            <button className="ds-btn ds-btn--secondary" type="button" onClick={() => void logout()} disabled={busy}>
              <LogOut size={16} /> Sign out
            </button>
          </div>
          <div className={styles.profileGrid}>
            <div>
              <dt>Username</dt>
              <dd className="is-mono">{user.username}</dd>
            </div>
            <div>
              <dt>Role intent</dt>
              <dd>{roleLabel(user.role)}</dd>
            </div>
            <div>
              <dt>Created (UTC)</dt>
              <dd>{user.created_at}</dd>
            </div>
            <div>
              <dt>Session</dt>
              <dd>Bearer token stored in this browser</dd>
            </div>
          </div>
          {notice ? (
            <div className={`${styles.stateBanner} ${styles.stateSuccess}`} role="status">
              <CheckCircle2 size={16} /> <span>{notice}</span>
            </div>
          ) : null}
        </section>
      ) : (
        <section className="ds-panel">
          <div className="ds-panel__header">
            <div>
              <p className="ds-panel__eyebrow">Credentials</p>
              <h2>{mode === 'login' ? 'Sign in' : 'Create account'}</h2>
            </div>
            <div className={styles.modeSwitch} role="tablist" aria-label="Account mode">
              <button
                type="button"
                className={mode === 'login' ? styles.modeActive : undefined}
                aria-selected={mode === 'login'}
                onClick={() => { setMode('login'); setError(''); setNotice('') }}
              >
                <LogIn size={14} /> Sign in
              </button>
              <button
                type="button"
                className={mode === 'register' ? styles.modeActive : undefined}
                aria-selected={mode === 'register'}
                onClick={() => { setMode('register'); setError(''); setNotice('') }}
              >
                <UserPlus size={14} /> Register
              </button>
            </div>
          </div>

          <form className={styles.form} onSubmit={(event) => void submit(event)}>
            <label className="ds-field">
              <span>Username</span>
              <input
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                autoComplete="username"
                placeholder="e.g. alice_research"
                required
                minLength={3}
                maxLength={32}
              />
            </label>
            <label className="ds-field">
              <span>Password</span>
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                placeholder="At least 8 characters"
                required
                minLength={8}
                maxLength={128}
              />
            </label>
            {mode === 'register' ? (
              <>
                <label className="ds-field">
                  <span>Display name (optional)</span>
                  <input
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    autoComplete="nickname"
                    placeholder="Shown on the public directory"
                    maxLength={64}
                  />
                </label>
                <label className="ds-field">
                  <span>Future marketplace role</span>
                  <select value={role} onChange={(event) => setRole(event.target.value as AuthRole)}>
                    {ROLE_OPTIONS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label} — {item.hint}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : null}

            {error ? (
              <div className={`${styles.stateBanner} ${styles.stateDanger}`} role="alert">
                <AlertCircle size={16} /> <span>{error}</span>
              </div>
            ) : null}
            {notice ? (
              <div className={`${styles.stateBanner} ${styles.stateSuccess}`} role="status">
                <CheckCircle2 size={16} /> <span>{notice}</span>
              </div>
            ) : null}

            <div className={styles.actions}>
              <button className="ds-btn ds-btn--primary" type="submit" disabled={busy}>
                <KeyRound size={16} />
                {busy ? 'Working…' : mode === 'login' ? 'Sign in' : 'Create account'}
              </button>
              <p className={styles.hint}>
                Passwords are hashed with PBKDF2 before storage. No email verification in this prototype.
              </p>
            </div>
          </form>
        </section>
      )}

      <section className="ds-panel">
        <div className="ds-panel__header">
          <div>
            <p className="ds-panel__eyebrow">Directory</p>
            <h2>Registered profiles</h2>
          </div>
          <span className="ds-panel__meta">
            <Users size={14} /> {profiles.length} public · no secrets
          </span>
        </div>
        {profilesError ? (
          <div className={`${styles.stateBanner} ${styles.stateDanger}`} role="alert">
            <AlertCircle size={16} /> <span>{profilesError}</span>
          </div>
        ) : profiles.length === 0 ? (
          <div className={styles.empty}>
            No accounts yet. Register above to create the first profile on {storageLabel}.
          </div>
        ) : (
          <div className="ds-table-scroll">
            <table className="ds-table">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Display name</th>
                  <th>Role intent</th>
                  <th>Created (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {profiles.map((row) => (
                  <tr key={row.id} className={user?.id === row.id ? 'is-selected' : undefined}>
                    <td className="is-mono">{row.username}</td>
                    <td>{row.display_name}</td>
                    <td>{roleLabel(row.role)}</td>
                    <td className="is-mono">{row.created_at}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
