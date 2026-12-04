import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  AlertCircle, AlertTriangle, ChevronDown, ChevronLeft, ChevronRight,
  Database, FileText, LockKeyhole, RefreshCw,
  Search, SlidersHorizontal, Wallet, Wifi,
} from 'lucide-react'
import { getJson } from './api'
import styles from './SpotTestnetReadOnly.module.css'

type LoadState = 'idle' | 'loading' | 'ready' | 'error'
type SymbolCode = 'BTCUSDT' | 'ETHUSDT'

type NetworkInfo = {
  environment: string
  baseUrl: string
  submitEnabled: boolean
  minSpend: string | null
  maxSpend: string | null
}
type PingInfo = {
  status: string
  environment: string
  baseUrl: string
  serverTimeMs: number | null
}
type Balance = {
  asset: string
  free: string
  locked: string
}
type AccountInfo = { canTrade: boolean | null; balances: Balance[] }
type FilterDetails = Record<string, string | number | boolean | null>
type SymbolInfo = {
  symbol: string
  status: string
  baseAsset: string
  quoteAsset: string
  orderTypes: string[]
  filters: Record<string, FilterDetails>
  raw: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function normalizeNetwork(value: unknown): NetworkInfo {
  if (!isRecord(value) || typeof value.submit_enabled !== 'boolean') {
    throw new Error('Unexpected /stage2/info response; order submission state is unknown.')
  }
  return {
    environment: asString(value.environment),
    baseUrl: asString(value.base_url),
    submitEnabled: value.submit_enabled,
    minSpend: asString(value.quote_min_usdt) || null,
    maxSpend: asString(value.quote_max_usdt) || null,
  }
}

function normalizePing(value: unknown): PingInfo {
  if (!isRecord(value) || typeof value.status !== 'string') {
    throw new Error('Unexpected /testnet/ping response format.')
  }
  const time = Number(value.server_time_ms)
  return {
    status: value.status,
    environment: asString(value.environment),
    baseUrl: asString(value.base_url),
    serverTimeMs: value.server_time_ms == null || !Number.isFinite(time) ? null : time,
  }
}

function normalizeAccount(value: unknown): AccountInfo {
  if (!isRecord(value) || !Array.isArray(value.balances)) {
    throw new Error('Unexpected /testnet/account response format.')
  }
  const balances = value.balances.map((item): Balance | null => {
    if (!isRecord(item) || typeof item.asset !== 'string') return null
    return {
      asset: item.asset,
      free: asString(item.free) || '0',
      locked: asString(item.locked) || '0',
    }
  }).filter((item): item is Balance => item !== null)
  return {
    canTrade: typeof value.can_trade === 'boolean' ? value.can_trade : null,
    balances,
  }
}

function normalizeSymbol(value: unknown): SymbolInfo {
  if (!isRecord(value) || typeof value.symbol !== 'string') {
    throw new Error('Unexpected /testnet/symbol response format.')
  }
  const filters: Record<string, FilterDetails> = {}
  if (isRecord(value.filters)) {
    for (const [name, item] of Object.entries(value.filters)) {
      if (!isRecord(item)) continue
      const entries = Object.entries(item).filter(([, val]) =>
        val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean',
      ) as Array<[string, string | number | boolean | null]>
      filters[name] = Object.fromEntries(entries)
    }
  }
  return {
    symbol: value.symbol,
    status: asString(value.status),
    baseAsset: asString(value.base_asset),
    quoteAsset: asString(value.quote_asset),
    orderTypes: Array.isArray(value.order_types)
      ? value.order_types.filter((v): v is string => typeof v === 'string')
      : [],
    filters,
    raw: value,
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readWithTimeout<T>(path: string, timeoutMs = 15000): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await getJson<T>(path, controller.signal)
  } catch (error: unknown) {
    if (controller.signal.aborted) throw new Error(`Request exceeded ${timeoutMs / 1000} seconds; check network connectivity.`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function utcTime(ms: number | null): string {
  if (ms === null) return 'Not reported'
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? 'Invalid timestamp' : `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`
}

function nonZero(value: string): boolean {
  const num = Number(value)
  return Number.isFinite(num) && num !== 0
}

function amount(value: string): string {
  // Add separators without changing the original numeric precision.
  const matched = value.trim().match(/^(-?)(\d+)(\.\d+)?$/)
  if (!matched) return value
  return `${matched[1]}${matched[2].replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${matched[3] ?? ''}`
}

function StateLine({ state, error }: { state: LoadState; error: string }) {
  if (state === 'loading') {
    return (
      <div className={`ds-banner ${styles.inlineBanner}`} role="status">
        <RefreshCw size={16} /> Contacting FastAPI...
      </div>
    )
  }
  if (state === 'error') {
    return (
      <div className={`ds-banner ds-banner--danger ${styles.inlineBanner}`} role="alert">
        <AlertCircle size={16} /> {error}
      </div>
    )
  }
  return null
}

function Stat({ label, value, caption, tone = 'default' }: {
  label: string; value: string; caption: string; tone?: 'default' | 'positive' | 'danger'
}) {
  return (
    <div className={styles.statCard}>
      <div className={styles.statLabel}>{label}</div>
      <div className={`${styles.statValue} ${tone === 'positive' ? styles.positive : tone === 'danger' ? styles.danger : ''}`}>{value}</div>
      <div className={styles.statCaption}>{caption}</div>
    </div>
  )
}

function PanelHeading({ heading, action }: {
  heading: string; action?: ReactNode
}) {
  return (
    <div className="ds-panel__header">
      <div><h2>{heading}</h2></div>
      {action}
    </div>
  )
}

function DetailNumber({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.ruleMetric}>
      <span>{label}</span>
      <strong title={value}>{value || '—'}</strong>
    </div>
  )
}

export default function SpotTestnetReadOnly() {
  const [info, setInfo] = useState<NetworkInfo | null>(null)
  const [infoState, setInfoState] = useState<LoadState>('loading')
  const [infoError, setInfoError] = useState('')
  const [ping, setPing] = useState<PingInfo | null>(null)
  const [pingState, setPingState] = useState<LoadState>('idle')
  const [pingError, setPingError] = useState('')
  const [account, setAccount] = useState<AccountInfo | null>(null)
  const [accountState, setAccountState] = useState<LoadState>('idle')
  const [accountError, setAccountError] = useState('')
  const [symbol, setSymbol] = useState<SymbolCode>('BTCUSDT')
  const [rules, setRules] = useState<SymbolInfo | null>(null)
  const [rulesState, setRulesState] = useState<LoadState>('idle')
  const [rulesError, setRulesError] = useState('')
  const [query, setQuery] = useState('')
  const [hideZero, setHideZero] = useState(true)
  const [pageSize, setPageSize] = useState(25)
  const [balancePage, setBalancePage] = useState(1)

  async function loadInfo() {
    setInfoState('loading')
    setInfoError('')
    setInfo(null)
    try {
      const value = normalizeNetwork(await readWithTimeout<unknown>('/stage2/info', 12000))
      setInfo(value)
      setInfoState('ready')
    } catch (error: unknown) {
      setInfoError(message(error))
      setInfoState('error')
    }
  }

  useEffect(() => {
    // Local configuration is read once on page entry. No Binance request or order is sent.
    void loadInfo()
  }, [])

  async function loadPing() {
    setPingState('loading')
    setPingError('')
    setPing(null)
    try {
      const value = normalizePing(await readWithTimeout<unknown>('/testnet/ping'))
      setPing(value)
      setPingState('ready')
    } catch (error: unknown) {
      setPingError(message(error))
      setPingState('error')
    }
  }

  async function loadRules() {
    setRulesState('loading')
    setRulesError('')
    setRules(null)
    try {
      const value = normalizeSymbol(await readWithTimeout<unknown>(`/testnet/symbol/${symbol}`))
      if (value.symbol !== symbol) throw new Error(`Unexpected symbol returned: ${value.symbol}`)
      setRules(value)
      setRulesState('ready')
    } catch (error: unknown) {
      setRulesError(message(error))
      setRulesState('error')
    }
  }

  async function loadAccount() {
    // Defense in depth: do not invoke the credentialed GET until the local
    // Stage 2 service confirms an exact Testnet host and a disabled submit switch.
    if (infoState !== 'ready' || info?.baseUrl !== 'https://testnet.binance.vision' || info?.submitEnabled !== false) {
      setAccount(null)
      setAccountError('Account query blocked until Stage 2 confirms the Spot Testnet host and disabled order submission.')
      setAccountState('error')
      return
    }
    setAccountState('loading')
    setAccountError('')
    setAccount(null)
    setBalancePage(1)
    try {
      const value = normalizeAccount(await readWithTimeout<unknown>('/testnet/account', 20000))
      setAccount(value)
      setAccountState('ready')
    } catch (error: unknown) {
      setAccountError(message(error))
      setAccountState('error')
    }
  }

  const visibleBalances = useMemo(() => {
    const term = query.trim().toLowerCase()
    return (account?.balances ?? [])
      .filter((row) => !term || row.asset.toLowerCase().includes(term))
      .filter((row) => !hideZero || nonZero(row.free) || nonZero(row.locked))
      .sort((a, b) => {
        const preferred = ['USDT', 'BTC', 'ETH', 'BNB']
        const aRank = preferred.indexOf(a.asset)
        const bRank = preferred.indexOf(b.asset)
        if (aRank >= 0 && bRank >= 0) return aRank - bRank
        if (aRank >= 0) return -1
        if (bRank >= 0) return 1
        return a.asset.localeCompare(b.asset)
      })
  }, [account, query, hideZero])

  const activeBalanceCount = account?.balances.filter((row) => nonZero(row.free) || nonZero(row.locked)).length ?? 0
  const pageCount = Math.max(1, Math.ceil(visibleBalances.length / pageSize))
  const currentPage = Math.min(balancePage, pageCount)
  const pageStart = visibleBalances.length ? (currentPage - 1) * pageSize + 1 : 0
  const pageEnd = Math.min(currentPage * pageSize, visibleBalances.length)
  const paginatedBalances = visibleBalances.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  const safeHost = info?.baseUrl === 'https://testnet.binance.vision'
  const orderStatus = infoState === 'ready'
    ? info?.submitEnabled ? 'ENABLED' : 'DISABLED'
    : 'UNKNOWN'
  const connectionStatus = pingState === 'ready'
    ? ping?.status.toLowerCase() === 'reachable' ? 'Reachable' : ping?.status ?? 'Unknown'
    : pingState === 'error' ? 'Unavailable' : 'Not checked'
  const quote = rules?.filters.NOTIONAL ?? rules?.filters.MIN_NOTIONAL ?? null
  const lot = rules?.filters.LOT_SIZE ?? null
  const marketLot = rules?.filters.MARKET_LOT_SIZE ?? null
  const getRule = (record: FilterDetails | null, keys: string[]) => {
    if (!record) return 'Not provided'
    for (const key of keys) {
      const val = record[key]
      if (val !== undefined && val !== null) return String(val)
    }
    return 'Not provided'
  }

  return (
    <div className={styles.page}>
      <header className="ds-page-header">
        <div>
          <h1>Spot Testnet overview</h1>
          <p>Monitor virtual balances, exchange connectivity and symbol filters using the existing FastAPI service.</p>
        </div>
        <span className="ds-badge"><LockKeyhole size={16} /> Read-only</span>
      </header>

      <div className="ds-banner">
        Testnet data only. No orders are placed from this page.
        Binance API credentials remain on the FastAPI server and are never accepted here.
      </div>

      {info?.submitEnabled === true && (
        <div className={`${styles.stateBanner} ${styles.stateWarning}`} role="alert">
          <AlertTriangle size={16} />
          <div>
            <strong>Backend order submission is ENABLED.</strong>
            <p>Phase 5 itself is still read-only, but the existing Stage 2 backend can accept orders. To keep your demo safe, restore ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION=0 and restart the unified backend.</p>
          </div>
        </div>
      )}
      {infoState === 'ready' && !safeHost && (
        <div className={`${styles.stateBanner} ${styles.stateWarning}`} role="alert">
          <AlertTriangle size={16} />
          <div>
            <strong>Unexpected Stage 2 API hostname.</strong>
            <p>Expected https://testnet.binance.vision but received {info?.baseUrl || '(missing)'}. Stop here and inspect your backend configuration before using authenticated queries.</p>
          </div>
        </div>
      )}
      <StateLine state={infoState} error={infoError} />

      <div className={styles.kpis}>
        <Stat
          label="Testnet connection"
          value={connectionStatus}
          caption={ping?.baseUrl || 'Requires a manual connection check'}
          tone={connectionStatus === 'Reachable' ? 'positive' : 'default'}
        />
        <Stat
          label="Account trading permission"
          value={account?.canTrade === true ? 'Allowed' : account?.canTrade === false ? 'Restricted' : 'Not checked'}
          caption="Account permission only, not an order action"
          tone={account?.canTrade ? 'positive' : 'default'}
        />
        <Stat
          label="Nonzero assets"
          value={account ? String(activeBalanceCount) : '—'}
          caption="Virtual assets returned by the Testnet"
        />
        <Stat
          label="Order submission switch"
          value={orderStatus}
          caption="Read from GET /stage2/info"
          tone={info?.submitEnabled === true ? 'danger' : infoState === 'ready' ? 'positive' : 'default'}
        />
      </div>

      <section className="ds-panel">
        <PanelHeading
          heading="Spot Testnet connectivity"
          action={(
            <div className={styles.topButtons}>
              <button type="button" className="ds-btn ds-btn--secondary" disabled={infoState === 'loading'} onClick={() => void loadInfo()}>
                <RefreshCw size={16} /> {infoState === 'loading' ? 'Loading safety…' : 'Refresh safety status'}
              </button>
              <button type="button" className="ds-btn ds-btn--secondary" disabled={pingState === 'loading'} onClick={() => void loadPing()}>
                <Wifi size={16} /> {pingState === 'loading' ? 'Checking…' : 'Check connection'}
              </button>
            </div>
          )}
        />
        <div className={styles.connectionGrid}>
          <div>
            <span>Exchange environment</span>
            <strong>{ping?.environment || info?.environment || 'Binance Spot Testnet'}</strong>
          </div>
          <div>
            <span>API host</span>
            <code>{ping?.baseUrl || info?.baseUrl || 'Not checked'}</code>
          </div>
          <div>
            <span>Server time (UTC)</span>
            <strong>{utcTime(ping?.serverTimeMs ?? null)}</strong>
          </div>
          <div>
            <span>Safety switch</span>
            <strong className={infoState === 'ready' ? (info?.submitEnabled === true ? styles.danger : styles.positive) : ''}>{orderStatus}</strong>
          </div>
        </div>
        <StateLine state={pingState} error={pingError} />
        <div className="ds-panel__footer">
          Connection checks are public GET requests. No authenticated order endpoint is called.
        </div>
      </section>

      <section className="ds-panel">
        <PanelHeading
          heading="Virtual account balances"
          action={(
            <button
              type="button"
              className="ds-btn ds-btn--primary"
              disabled={accountState === 'loading' || infoState !== 'ready' || !safeHost || info?.submitEnabled === true}
              onClick={() => void loadAccount()}
            >
              <RefreshCw size={16} /> {accountState === 'loading' ? 'Loading…' : 'Read balances'}
            </button>
          )}
        />
        <p className={styles.sectionIntro}>
          Click to fetch your existing Spot Testnet account balances. Numbers are quantities of virtual assets, not USD valuations.
        </p>
        <StateLine state={accountState} error={accountError} />
        {account && (
          <>
            <div className={styles.tools}>
              <label className={`ds-control ${styles.searchControl}`}>
                <Search size={16} aria-hidden="true" />
                <span className={styles.srOnly}>Filter assets</span>
                <input
                  type="search"
                  value={query}
                  placeholder="Search assets (e.g. BTC, USDT)"
                  onChange={(event) => {
                    setQuery(event.target.value)
                    setBalancePage(1)
                  }}
                />
              </label>
              <label className={styles.toggle}>
                <input
                  type="checkbox"
                  checked={hideZero}
                  onChange={(event) => {
                    setHideZero(event.target.checked)
                    setBalancePage(1)
                  }}
                />
                Hide zero balances
              </label>
              <label className={`ds-field ${styles.pageSizeField}`}>
                <span>Rows per page</span>
                <span className={`ds-control ${styles.pageSizeControl}`}>
                  <select
                    value={pageSize}
                    onChange={(event) => {
                      setPageSize(Number(event.target.value))
                      setBalancePage(1)
                    }}
                  >
                    <option value={25}>25</option>
                    <option value={50}>50</option>
                    <option value={100}>100</option>
                  </select>
                  <ChevronDown size={16} aria-hidden="true" />
                </span>
              </label>
              <span className={styles.rowCount} aria-live="polite">
                {visibleBalances.length} matching · {account.balances.length} returned
              </span>
            </div>
            {visibleBalances.length ? (
              <div className={`ds-table-scroll ${styles.tableScroll}`}>
                <table className={`ds-table ${styles.balanceTable}`}>
                  <colgroup>
                    <col className={styles.colAsset} />
                    <col className={styles.colAmount} />
                    <col className={styles.colAmount} />
                    <col className={styles.colType} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>Asset</th>
                      <th className="is-number">Free (available)</th>
                      <th className="is-number">Locked</th>
                      <th>Balance type</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paginatedBalances.map((item) => (
                      <tr key={item.asset}>
                        <td><span className={styles.assetSymbol}>{item.asset}</span></td>
                        <td className="is-number">{amount(item.free)}</td>
                        <td className="is-number">{amount(item.locked)}</td>
                        <td><span className="ds-badge">Virtual</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className={styles.emptyBox}>No balances match the current filters.</div>
            )}
            {visibleBalances.length > 0 && (
              <nav className={styles.balancePager} aria-label="Virtual asset table pages">
                <span className={styles.pageRange}>Showing {pageStart}–{pageEnd} of {visibleBalances.length} assets</span>
                <div className={styles.pagerButtons}>
                  <button
                    type="button"
                    className="ds-btn ds-btn--secondary"
                    disabled={currentPage === 1}
                    onClick={() => setBalancePage(currentPage - 1)}
                    aria-label="Previous asset page"
                  >
                    <ChevronLeft size={16} /> Previous
                  </button>
                  <span aria-live="polite">Page {currentPage} of {pageCount}</span>
                  <button
                    type="button"
                    className="ds-btn ds-btn--secondary"
                    disabled={currentPage === pageCount}
                    onClick={() => setBalancePage(currentPage + 1)}
                    aria-label="Next asset page"
                  >
                    Next <ChevronRight size={16} />
                  </button>
                </div>
              </nav>
            )}
          </>
        )}
        {accountState === 'idle' && (
          <div className={styles.emptyBox}>
            <Wallet size={16} />
            <span>Your Testnet balances will appear after you click Read balances.</span>
          </div>
        )}
        <div className="ds-panel__footer">
          Balance queries use the locally configured Testnet API key on the backend. Never paste credentials into this page.
        </div>
      </section>

      <section className="ds-panel">
        <PanelHeading
          heading="Trading rules and symbol filters"
          action={<span className="ds-panel__meta"><SlidersHorizontal size={16} /> Exchange constraints</span>}
        />
        <div className={styles.ruleControls}>
          <label className="ds-field">
            <span>Trading pair</span>
            <span className="ds-control">
              <Database size={16} aria-hidden="true" />
              <select
                value={symbol}
                disabled={rulesState === 'loading'}
                onChange={(e) => {
                  setSymbol(e.target.value as SymbolCode)
                  setRules(null)
                  setRulesState('idle')
                  setRulesError('')
                }}
              >
                <option value="BTCUSDT">BTCUSDT</option>
                <option value="ETHUSDT">ETHUSDT</option>
              </select>
              <ChevronDown size={16} aria-hidden="true" />
            </span>
          </label>
          <button className="ds-btn ds-btn--secondary" type="button" disabled={rulesState === 'loading'} onClick={() => void loadRules()}>
            <FileText size={16} /> {rulesState === 'loading' ? 'Loading rules…' : 'View trading rules'}
          </button>
        </div>
        <StateLine state={rulesState} error={rulesError} />
        {rules && (
          <>
            <div className={styles.ruleHeader}>
              <strong>{rules.symbol}</strong>
              <span>{rules.baseAsset || 'Base'} / {rules.quoteAsset || 'Quote'}</span>
              <span className={rules.status === 'TRADING' ? 'ds-badge ds-badge--positive' : 'ds-badge ds-badge--warning'}>
                {rules.status || 'Unknown status'}
              </span>
            </div>
            <div className={styles.ruleMetrics}>
              <DetailNumber label="Lot size / min qty" value={getRule(lot, ['minQty'])} />
              <DetailNumber label="Lot size / step" value={getRule(lot, ['stepSize'])} />
              <DetailNumber label="Market lot / min qty" value={getRule(marketLot, ['minQty'])} />
              <DetailNumber label="Min notional" value={getRule(quote, ['minNotional', 'notional'])} />
            </div>
            <div className={styles.orderTypes}>
              <span>Supported order types</span>
              <div>{rules.orderTypes.map((item) => <span className="ds-badge" key={item}>{item}</span>)}</div>
            </div>
            <details className={styles.details}>
              <summary>Inspect full symbol response (JSON)</summary>
              <pre>{JSON.stringify(rules.raw, null, 2)}</pre>
            </details>
          </>
        )}
        {rulesState === 'idle' && (
          <div className={styles.emptyBox}>Select BTCUSDT or ETHUSDT, then click View trading rules.</div>
        )}
        <div className="ds-panel__footer">
          Filters are reported by Binance Spot Testnet and may change. They are not predictions or trading recommendations.
          Only GET requests in React Phase 5. Historical backtest fills are never sent to Binance.
        </div>
      </section>
    </div>
  )
}
