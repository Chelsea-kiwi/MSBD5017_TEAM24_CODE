// Read-only contract for the existing 5017 FastAPI GET endpoints.
export type RunRecord = {
  run_id: string
  status: string
  source?: string | null
  created_at?: string | null
  finished_at?: string | null
  report_hash?: string | null
  registered?: boolean | null
}
export type SummaryRow = {
  mode: string
  total_return?: number | string | null
  annualized_sharpe?: number | string | null
  max_drawdown?: number | string | null
  ending_equity_usdt?: number | string | null
  fill_count?: number | string | null
  [key: string]: unknown
}
export type EquityRow = {
  date: string
  mode: string
  equity_usdt: number | string | null
  [key: string]: unknown
}
export type TradeRow = {
  mode?: string | null
  [key: string]: unknown
}
export type BacktestResults = { summary: SummaryRow[]; equity: EquityRow[]; trades: TradeRow[] }
export const RSI14_MODE = 'rsi14_mean_reversion_v1'
export const ROLLING_VOL_MODE = 'rolling_volatility_60_90_v1'
export const STRATEGY_LABELS: Record<string, string> = {
  ma: 'MA Crossover',
  momentum: '20-day Momentum',
  mixed: 'Equal-weight MA + Momentum',
  buy_hold: 'Buy & Hold',
  switch: 'MA / Momentum Switch',
  rolling_volatility_60_90_v1: 'Rolling Volatility Switch (60/90)',
  donchian_breakout_20_10_v1: 'Donchian Channel Breakout (20/10)',
  bollinger_reversion_20_2_v1: 'Bollinger Bands Reversion (20, 2σ)',
  macd_crossover_12_26_9_v1: 'MACD Crossover (12/26/9)',
  [RSI14_MODE]: 'BTC/ETH RSI(14) Mean Reversion',
}
export const STRATEGY_COLORS: Record<string, string> = {
  ma: '#0F6E68',
  momentum: '#4E6B8A',
  mixed: '#B08440',
  buy_hold: '#6E6590',
  switch: '#B45C6C',
  rolling_volatility_60_90_v1: '#B45C6C',
  donchian_breakout_20_10_v1: '#1E88E5',
  bollinger_reversion_20_2_v1: '#D97706',
  macd_crossover_12_26_9_v1: '#15803D',
  [RSI14_MODE]: '#79519A',
}
export const labelFor = (mode: string) => STRATEGY_LABELS[mode] ?? mode
export type AuthRole = 'seeker' | 'provider' | 'both'
export type AuthUser = {
  id: number
  username: string
  display_name: string
  role: AuthRole | string
  created_at: string
}
export type AuthSession = { token: string; user: AuthUser }

export const AUTH_TOKEN_KEY = '5017_auth_token_v1'

export function readAuthToken(): string | null {
  try {
    const value = localStorage.getItem(AUTH_TOKEN_KEY)
    return value && value.startsWith('5017_') ? value : null
  } catch {
    return null
  }
}

export function writeAuthToken(token: string | null): void {
  try {
    if (!token) localStorage.removeItem(AUTH_TOKEN_KEY)
    else localStorage.setItem(AUTH_TOKEN_KEY, token)
  } catch {
    /* Browser privacy settings may disable localStorage. */
  }
}

async function readErrorDetail(response: Response): Promise<string> {
  let detail = `HTTP ${response.status}`
  try {
    const body: unknown = await response.json()
    if (body && typeof body === 'object' && 'detail' in body) {
      const raw = (body as { detail: unknown }).detail
      detail = Array.isArray(raw)
        ? raw.map((item) => (typeof item === 'object' && item && 'msg' in item
          ? String((item as { msg: unknown }).msg)
          : String(item))).join('; ')
        : String(raw)
    }
  } catch {
    /* Keep HTTP error if the body is not JSON. */
  }
  return detail
}

// This helper is GET-only; user-confirmed POST actions live in dedicated pages.
export async function getJson<T>(
  path: string,
  signal?: AbortSignal,
  options?: { auth?: boolean },
): Promise<T> {
  if (!path.startsWith('/')) throw new Error('Expected an API path')
  const headers: Record<string, string> = {}
  if (options?.auth) {
    const token = readAuthToken()
    if (token) headers.Authorization = `Bearer ${token}`
  }
  const response = await fetch(`/api${path}`, { method: 'GET', signal, headers })
  if (!response.ok) throw new Error(await readErrorDetail(response))
  return response.json() as Promise<T>
}

export async function postJson<T>(
  path: string,
  body?: unknown,
  options?: { auth?: boolean; signal?: AbortSignal },
): Promise<T> {
  if (!path.startsWith('/')) throw new Error('Expected an API path')
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (options?.auth) {
    const token = readAuthToken()
    if (token) headers.Authorization = `Bearer ${token}`
  }
  const response = await fetch(`/api${path}`, {
    method: 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: options?.signal,
  })
  if (!response.ok) throw new Error(await readErrorDetail(response))
  return response.json() as Promise<T>
}
export function toFiniteNumber(value: unknown): number | null {
  if (value == null || value === '') return null
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : null
}
export function formatPercent(value: unknown): string {
  const num = toFiniteNumber(value)
  return num == null ? '—' : `${(num * 100).toFixed(2)}%`
}
export function formatSharpe(value: unknown): string {
  const num = toFiniteNumber(value)
  return num == null ? '—' : num.toFixed(3)
}
export function formatUSDT(value: unknown): string {
  const num = toFiniteNumber(value)
  return num == null ? '—' : new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }).format(num)
}
export function formatDateUTC(value: string | undefined | null): string {
  if (!value) return '—'
  const day = value.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : value
}

export type PublicStrategySummary = {
  mode: string
  total_return?: string | number | null
  annualized_sharpe?: string | number | null
  max_drawdown?: string | number | null
  ending_equity_usdt?: string | number | null
  fill_count?: string | number | null
  [key: string]: unknown
}
export type PublicDailyValue = {
  mode: string
  date: string
  equity_usdt: string | number
  [key: string]: unknown
}
export type PublicReport = {
  schema_version: string
  strategies: Record<string, {
    summary: PublicStrategySummary
    daily_net_value: PublicDailyValue[]
  }>
}
export type MarketplaceListing = {
  run_id: string
  provider: string
  strategy_name: string
  description: string | null
  public_report: PublicReport
  result_hash: string
  strategy_commitment: string
  registered: boolean
  transaction_hash: string | null
  created_at: string
}
