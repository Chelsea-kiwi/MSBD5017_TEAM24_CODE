import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Activity, ArrowDownRight, ArrowUpRight, BarChart3, CheckCircle2,
  ChevronDown, Clock3, Database, ExternalLink, FileClock, GitBranch,
  LayoutDashboard, LockKeyhole, RefreshCw, ShieldCheck, Store, UserRound, Wallet,
  AlertCircle,
} from 'lucide-react'
import {
  CartesianGrid, Legend, Line, LineChart, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from 'recharts'
import type { AuthSession, AuthUser, BacktestResults, RunRecord, SummaryRow, TradeRow } from './api'
import {
  formatDateUTC, formatPercent, formatSharpe, formatUSDT, getJson,
  labelFor, readAuthToken, STRATEGY_COLORS, toFiniteNumber, writeAuthToken,
} from './api'
import styles from './App.module.css'
import AuthAccount from './AuthAccount'
import ExperimentHistory from './ExperimentHistory'
import RunBacktest from './RunBacktest'
import BlockchainVerification from './BlockchainVerification'
import Marketplace from './Marketplace'
import SpotTestnetReadOnly from './SpotTestnetReadOnly'
import TradingOrders from './TradingOrders'

type Page = 'strategy' | 'history' | 'backtest' | 'blockchain' | 'marketplace' | 'testnet' | 'orders' | 'account'
const WORKSPACE_ITEMS: {
  label: string
  icon: typeof LayoutDashboard
  page: Page | null
}[] = [
  { label: 'Strategy Dashboard', icon: LayoutDashboard, page: 'strategy' },
  { label: 'Marketplace', icon: Store, page: 'marketplace' },
  { label: 'Run Backtest', icon: Activity, page: 'backtest' },
  { label: 'Experiment History', icon: FileClock, page: 'history' },
  { label: 'Blockchain Verification', icon: ShieldCheck, page: 'blockchain' },
  { label: 'Spot Testnet (Read-only)', icon: Wallet, page: 'testnet' },
  { label: 'Trading & Orders', icon: GitBranch, page: 'orders' },
  { label: 'Account', icon: UserRound, page: 'account' },
]

function pageTitle(page: Page): string {
  switch (page) {
    case 'history': return 'Experiment History'
    case 'backtest': return 'Run Backtest'
    case 'blockchain': return 'Blockchain Verification'
    case 'marketplace': return 'Strategy Marketplace'
    case 'testnet': return 'Spot Testnet (Read-only)'
    case 'orders': return 'Trading & Orders'
    case 'account': return 'Account'
    default: return 'Strategy Dashboard'
  }
}

type LoadStatus = 'loading' | 'ready' | 'error'

function SectionHeader({
  eyebrow, title, aside,
}: { eyebrow?: string; title: string; aside?: ReactNode }) {
  return (
    <div className="ds-panel__header">
      <div>
        {eyebrow ? <p className="ds-panel__eyebrow">{eyebrow}</p> : null}
        <h2>{title}</h2>
      </div>
      {aside}
    </div>
  )
}

function LoadingPanel({ title }: { title: string }) {
  return (
    <div className="ds-banner" role="status">
      <div className={styles.loadingDot} />
      <span>{title}</span>
    </div>
  )
}

function EmptyPanel({ title, description }: { title: string; description: string }) {
  return (
    <div className={styles.emptyPanel}>
      <Database size={16} aria-hidden="true" />
      <h3>{title}</h3>
      <p>{description}</p>
    </div>
  )
}

function ErrorPanel({
  message, retry,
}: { message: string; retry?: () => void }) {
  return (
    <div className="ds-banner ds-banner--danger" role="alert">
      <AlertCircle size={20} aria-hidden="true" />
      <div>
        <strong>Unable to load research data</strong>
        <p>{message}</p>
        {retry && (
          <button className="ds-btn ds-btn--ghost" type="button" onClick={retry}>
            <RefreshCw size={16} /> Try again
          </button>
        )}
      </div>
    </div>
  )
}

function KpiCard({
  label, value, description, tone,
}: { label: string; value: string; description: string; tone?: 'positive' | 'negative' }) {
  return (
    <section className={styles.kpiCard}>
      <p>{label}</p>
      <div className={styles.kpiNumber}>
        <strong className={tone ? styles[tone] : ''}>{value}</strong>
        {tone === 'positive' ? <ArrowUpRight size={16} aria-hidden /> : null}
        {tone === 'negative' ? <ArrowDownRight size={16} aria-hidden /> : null}
      </div>
      <span>{description}</span>
    </section>
  )
}

function tradeCell(value: unknown): string {
  if (value == null) return '—'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** Presentation only: keep original values in the API and show full precision on hover. */
function formattedTradeCell(value: unknown, column: string): string {
  const raw = tradeCell(value)
  if (typeof value !== 'number' && typeof value !== 'string') return raw
  const stringValue = String(value).trim()
  if (!/^[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(stringValue)) return raw
  const number = Number(stringValue)
  if (!Number.isFinite(number)) return raw
  const key = column.toLowerCase()
  const precision = /(?:^|_)(?:quantity|qty)(?:_|$)/.test(key) ? 8
    : /(?:commission|fee)/.test(key) ? 8
    : /(?:notional|quote|usdt|value)/.test(key) ? 2
    : /(?:price|rate)/.test(key) ? 4 : null
  if (precision === null) return raw
  // Do not turn a tiny non-zero trade quantity into a displayed zero.
  if (number !== 0 && Math.abs(number) < Math.pow(10, -precision)) {
    return `${number < 0 ? '−' : ''}<${Math.pow(10, -precision).toFixed(precision)}`
  }
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: precision === 2 ? 2 : 0,
    maximumFractionDigits: precision,
  }).format(number)
}

/** Round axis bounds onto a clean linear step so Y ticks stay arithmetic. */
function niceEquityDomain(dataMin: number, dataMax: number): [number, number] {
  if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) return [0, 1]
  if (dataMin === dataMax) {
    const pad = Math.max(Math.abs(dataMin) * 0.05, 100)
    return [dataMin - pad, dataMax + pad]
  }
  const span = dataMax - dataMin
  const rough = (span * 1.12) / 4
  const power = 10 ** Math.floor(Math.log10(Math.max(rough, Number.EPSILON)))
  const normalized = rough / power
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * power
  return [Math.floor(dataMin / step) * step, Math.ceil(dataMax / step) * step]
}

function axisUSDT(value: number): string {
  if (!Number.isFinite(value)) return ''
  const sign = value < 0 ? '−' : ''
  const abs = Math.abs(value)
  if (abs >= 1000) {
    const k = abs / 1000
    // Keep one decimal when needed so 11.2k is not rounded down to 11k.
    return `${sign}${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`
  }
  return `${sign}${Math.round(abs)}`
}

export default function App() {
  const [page, setPage] = useState<Page>('strategy')
  const [allRuns, setAllRuns] = useState<RunRecord[]>([])
  const [runs, setRuns] = useState<RunRecord[]>([])
  const [runStatus, setRunStatus] = useState<LoadStatus>('loading')
  const [runError, setRunError] = useState('')
  const [selectedRunId, setSelectedRunId] = useState('')
  const [results, setResults] = useState<BacktestResults | null>(null)
  const [resultStatus, setResultStatus] = useState<LoadStatus>('loading')
  const [resultError, setResultError] = useState('')
  const [selectedMode, setSelectedMode] = useState('ma')
  const [reloadCount, setReloadCount] = useState(0)
  const [authUser, setAuthUser] = useState<AuthUser | null>(null)
  const [authReady, setAuthReady] = useState(false)

  const refresh = useCallback(() => setReloadCount((count) => count + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    const token = readAuthToken()
    if (!token) {
      setAuthUser(null)
      setAuthReady(true)
      return () => controller.abort()
    }
    getJson<AuthUser>('/auth/me', controller.signal, { auth: true })
      .then((user) => {
        setAuthUser(user)
        setAuthReady(true)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        writeAuthToken(null)
        setAuthUser(null)
        setAuthReady(true)
      })
    return () => controller.abort()
  }, [])

  const handleSessionChange = useCallback((session: AuthSession | null) => {
    setAuthUser(session?.user ?? null)
    setAuthReady(true)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setRunStatus('loading')
    setRunError('')
    getJson<RunRecord[]>('/runs', controller.signal)
      .then((rows) => {
        if (!Array.isArray(rows)) throw new Error('The /runs response is not a list.')
        const completed = rows.filter((row) => row && row.status === 'completed')
        setAllRuns(rows)
        setRuns(completed)
        setSelectedRunId((previous) =>
          completed.some((row) => row.run_id === previous)
            ? previous : (completed[0]?.run_id ?? '')
        )
        setRunStatus('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setAllRuns([])
        setRuns([])
        setSelectedRunId('')
        setRunError(error instanceof Error ? error.message : String(error))
        setRunStatus('error')
      })
    return () => controller.abort()
  }, [reloadCount])

  useEffect(() => {
    if (!selectedRunId || page !== 'strategy') {
      setResults(null)
      setResultStatus('ready')
      return
    }
    const controller = new AbortController()
    setResultStatus('loading')
    setResultError('')
    setResults(null)
    const root = `/runs/${encodeURIComponent(selectedRunId)}/results`
    Promise.all([
      getJson<BacktestResults['summary']>(`${root}/summary`, controller.signal),
      getJson<BacktestResults['equity']>(`${root}/equity`, controller.signal),
      getJson<BacktestResults['trades']>(`${root}/trades`, controller.signal),
    ])
      .then(([summary, equity, trades]) => {
        if (!Array.isArray(summary) || !Array.isArray(equity) || !Array.isArray(trades)) {
          throw new Error('One or more result endpoints returned an unexpected format.')
        }
        setResults({ summary, equity, trades })
        setResultStatus('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setResultError(error instanceof Error ? error.message : String(error))
        setResultStatus('error')
      })
    return () => controller.abort()
  }, [selectedRunId, reloadCount, page])

  const selectedRun = runs.find((run) => run.run_id === selectedRunId)
  const summaries = results?.summary ?? []
  const modes = summaries.map((row) => row.mode)
  const mode = modes.includes(selectedMode) ? selectedMode : (modes[0] ?? 'ma')
  const selectedSummary = summaries.find((row) => row.mode === mode)

  const chartData = useMemo(() => {
    if (!results) return []
    const byDay = new Map<string, Record<string, string | number>>()
    for (const item of results.equity) {
      if (!item?.date || !item.mode) continue
      const value = toFiniteNumber(item.equity_usdt)
      if (value == null) continue
      const day = String(item.date).slice(0, 10)
      const current = byDay.get(day) ?? { date: day }
      current[item.mode] = value
      byDay.set(day, current)
    }
    return Array.from(byDay.values()).sort((a, b) =>
      String(a.date).localeCompare(String(b.date))
    )
  }, [results])

  const dateStart = chartData.length ? String(chartData[0].date) : null
  const dateEnd = chartData.length ? String(chartData[chartData.length - 1].date) : null

  const filteredTrades = useMemo(
    () => (results?.trades ?? []).filter((row) => row.mode === mode),
    [results, mode],
  )
  const tradeColumns = useMemo(
    () => Array.from(new Set(filteredTrades.flatMap((row) => Object.keys(row as TradeRow)))),
    [filteredTrades],
  )

  const totalReturnValue = toFiniteNumber(selectedSummary?.total_return)
  const refreshBusy = runStatus === 'loading' || (page === 'strategy' && resultStatus === 'loading')
  const apiState = runStatus === 'error' ? 'Offline' : (refreshBusy ? 'Checking…' : 'Connected')

  return (
    <div className={styles.appShell}>
      <aside className={styles.sidebar}>
        <div className={styles.brand}>
          <div className={styles.brandIcon}>
            <img src="/brand-logo.png" alt="5017 Research logo" />
          </div>
          <div>
            <strong>5017 Research</strong>
            <small>Quant Research Console</small>
          </div>
        </div>

        <div className={styles.sidebarSection}>
          <p className={styles.sidebarLabel}>Workspace</p>
          <nav aria-label="Research modules" className={styles.navigation}>
            {WORKSPACE_ITEMS.map(({ label, icon: Icon, page: itemPage }) => (
              itemPage ? (
                <button
                  type="button"
                  key={label}
                  aria-current={page === itemPage ? 'page' : undefined}
                  className={`${styles.navItem} ${styles.navClickable} ${page === itemPage ? styles.navActive : ''}`}
                  onClick={() => {
                    setPage(itemPage)
                    window.scrollTo({ top: 0, behavior: 'auto' })
                  }}
                >
                  <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ) : (
                <div key={label} className={`${styles.navItem} ${styles.navDisabled}`} title="Available in the existing Streamlit dashboard">
                  <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span>{label}</span>
                </div>
              )
            ))}
          </nav>
        </div>

        <div className={styles.sidebarBottom}>
          <button
            type="button"
            className={styles.accountChip}
            onClick={() => {
              setPage('account')
              window.scrollTo({ top: 0, behavior: 'auto' })
            }}
          >
            <UserRound size={16} />
            <div>
              <strong>{authUser ? authUser.display_name : 'Guest'}</strong>
              <span>{authUser ? `@${authUser.username}` : 'Sign in to scaffold marketplace accounts'}</span>
            </div>
          </button>
          <div className={styles.readOnlyBox}>
            <LockKeyhole size={16} />
            <div>
              <strong>{page === 'backtest' ? 'Controlled submission' :
                page === 'blockchain' ? 'No chain registration' : page === 'testnet' ? 'Testnet · read-only' : page === 'orders' ? 'Testnet · manual control' : page === 'account' ? 'Account auth' : 'Read-only mode'}</strong>
              <span>{page === 'backtest'
                ? 'New backtests require review and explicit confirmation.'
                : page === 'blockchain'
                  ? 'Manual integrity checks only. No blockchain transactions.'
                  : page === 'testnet'
                    ? 'Virtual balances and public rules. No order requests.'
                    : page === 'orders'
                      ? 'History and status checks first. Orders require backend enablement and explicit confirmation.'
                      : page === 'account'
                        ? 'Register and sign in (Neon if DATABASE_URL is set, else local SQLite). Marketplace features remain future work.'
                      : 'No orders or jobs are submitted on this page.'}</span>
            </div>
          </div>
          <div className={styles.sidebarFoot}>5017 / Research workspace <span>v0.7</span></div>
        </div>
      </aside>

      <main className={styles.main}>
        <div className={styles.topbar}>
          <div className={styles.breadcrumb}>
            <span>Research</span><span>/</span>
            <strong>{pageTitle(page)}</strong>
          </div>
          <div className={styles.topActions}>
            <span className={`ds-badge ${runStatus === 'error' ? 'ds-badge--negative' : 'ds-badge--positive'}`}>
              API {apiState}
            </span>
            <button className="ds-btn ds-btn--secondary" type="button" onClick={refresh} disabled={refreshBusy}>
              <RefreshCw size={16} aria-hidden="true" />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <div className={styles.content}>
          {page === 'account' ? (
            <AuthAccount
              user={authUser}
              authReady={authReady}
              onSessionChange={handleSessionChange}
            />
          ) : page === 'history' ? (
            runStatus === 'error' ? (
              <ErrorPanel message={`${runError} — check FastAPI on 127.0.0.1:8010 and the Vite proxy.`} retry={refresh} />
            ) : runStatus === 'loading' ? (
              <LoadingPanel title="Loading saved experiments…" />
            ) : (
              <ExperimentHistory
                runs={allRuns}
                onOpenDashboard={(runId) => {
                  setSelectedRunId(runId)
                  setPage('strategy')
                  window.scrollTo({ top: 0, behavior: 'auto' })
                }}
              />
            )
          ) : page === 'testnet' ? (
            <SpotTestnetReadOnly />
          ) : page === 'orders' ? (
            <TradingOrders completedRuns={runs} />
          ) : page === 'marketplace' ? (
            <Marketplace />
          ) : page === 'blockchain' ? (
            <BlockchainVerification
              runs={allRuns}
              runsStatus={runStatus}
              runsError={runError}
              refreshRuns={refresh}
              onOpenHistory={() => {
                setPage('history')
                refresh()
                window.scrollTo({ top: 0, behavior: 'auto' })
              }}
            />
          ) : page === 'backtest' ? (
            <RunBacktest
              runs={allRuns}
              runsStatus={runStatus}
              runsError={runError}
              refreshRuns={refresh}
              onSubmitted={() => refresh()}
              onOpenHistory={() => {
                setPage('history')
                refresh()
                window.scrollTo({ top: 0, behavior: 'auto' })
              }}
            />
          ) : (
            <>
          <header className="ds-page-header">
            <div>
              <h1>Strategy performance</h1>
              <p>Compare historical strategy outcomes, drawdowns and simulated fills.</p>
            </div>
            <span className="ds-badge"><Clock3 size={16} /> Historical simulation</span>
          </header>
          <div className="ds-banner">
            Backtrader historical run. Dates are UTC. Simulated fills are not Binance orders.
          </div>

          {runStatus === 'error' ? (
            <ErrorPanel message={`${runError} — check FastAPI on 127.0.0.1:8010 and the Vite proxy.`} retry={refresh} />
          ) : runStatus === 'loading' ? (
            <LoadingPanel title="Loading completed backtest experiments…" />
          ) : runs.length === 0 ? (
            <EmptyPanel title="No completed experiments yet" description="Run a backtest from the existing Streamlit application, then refresh this dashboard." />
          ) : (
            <>
              <section className={styles.selectors} aria-label="Backtest selection">
                <label className="ds-field">
                  <span>Completed experiment</span>
                  <span className="ds-control">
                    <Database size={16} aria-hidden="true" />
                    <select value={selectedRunId} onChange={(event) => setSelectedRunId(event.target.value)}>
                      {runs.map((run) => (
                        <option key={run.run_id} value={run.run_id}>
                          {run.run_id} · {run.source ?? 'backtest'}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={16} aria-hidden="true" />
                  </span>
                </label>
                <label className="ds-field">
                  <span>Selected strategy</span>
                  <span className="ds-control">
                    <BarChart3 size={16} aria-hidden="true" />
                    <select value={mode} onChange={(event) => setSelectedMode(event.target.value)} disabled={!modes.length}>
                      {modes.map((item) => (
                        <option key={item} value={item}>{labelFor(item)}</option>
                      ))}
                    </select>
                    <ChevronDown size={16} aria-hidden="true" />
                  </span>
                </label>
                <div className={styles.timeframe}>
                  <span>Time range, UTC</span>
                  <strong>{dateStart && dateEnd ? `${formatDateUTC(dateStart)} — ${formatDateUTC(dateEnd)}` : 'Awaiting data'}</strong>
                  <small>{selectedRun?.status === 'completed' ? 'Completed experiment' : 'Historical data only'}</small>
                </div>
              </section>

              {resultStatus === 'error' ? (
                <ErrorPanel message={resultError} retry={refresh} />
              ) : resultStatus === 'loading' ? (
                <LoadingPanel title="Fetching summary, daily equity and simulated fills…" />
              ) : (
                <>
                  <div className={styles.kpiContext}>
                    <span className={styles.strategyMarker} style={{ background: STRATEGY_COLORS[mode] ?? '#5B6776' }} />
                    <strong>{labelFor(mode)}</strong>
                    <span>Selected strategy</span>
                  </div>
                  <div className={styles.kpiGrid}>
                    <KpiCard
                      label="Total return"
                      value={formatPercent(selectedSummary?.total_return)}
                      description="Cumulative historical performance"
                      tone={totalReturnValue == null ? undefined : totalReturnValue < 0 ? 'negative' : 'positive'}
                    />
                    <KpiCard label="Sharpe ratio" value={formatSharpe(selectedSummary?.annualized_sharpe)} description="Risk-adjusted metric, unitless" />
                    <KpiCard label="Max drawdown" value={formatPercent(selectedSummary?.max_drawdown)} description="Historical peak-to-trough decline" />
                    <KpiCard label="Final equity" value={formatUSDT(selectedSummary?.ending_equity_usdt)} description="Portfolio value, USDT" />
                  </div>

                  <section className="ds-panel">
                    <SectionHeader
                      title="Portfolio equity"
                      aside={<span className="ds-panel__meta">Daily close, USDT</span>}
                    />
                    {chartData.length ? (
                      <div className={styles.chartContainer}>
                        <ResponsiveContainer width="100%" height={340}>
                          <LineChart data={chartData} margin={{ top: 12, right: 12, left: 0, bottom: 6 }}>
                            <CartesianGrid stroke="#E6EAEF" strokeDasharray="0" vertical={false} />
                            <XAxis
                              dataKey="date"
                              stroke="#C9D2DC"
                              tickLine={false}
                              axisLine={false}
                              tick={{ fill: '#5B6776', fontSize: 11, fontFamily: 'IBM Plex Sans' }}
                              tickFormatter={(value: string) => value.slice(5)}
                              minTickGap={32}
                            />
                            <YAxis
                              stroke="#C9D2DC"
                              tickLine={false}
                              axisLine={false}
                              width={52}
                              allowDecimals={false}
                              tickCount={5}
                              domain={([dataMin, dataMax]) => niceEquityDomain(dataMin, dataMax)}
                              tick={{ fill: '#5B6776', fontSize: 11, fontFamily: 'IBM Plex Sans' }}
                              tickFormatter={axisUSDT}
                            />
                            <Tooltip
                              formatter={(value) => `${formatUSDT(value)} USDT`}
                              contentStyle={{
                                background: '#FFFFFF', border: '1px solid #E6EAEF',
                                borderRadius: 6, fontSize: 12, boxShadow: 'none',
                              }}
                            />
                            <Legend verticalAlign="bottom" height={36} wrapperStyle={{ fontSize: 12 }} />
                            {modes.map((item) => (
                              <Line
                                key={item}
                                dataKey={item}
                                name={labelFor(item)}
                                type="linear"
                                stroke={STRATEGY_COLORS[item] ?? '#5B6776'}
                                strokeWidth={item === mode ? 2.25 : 1.25}
                                strokeOpacity={item === mode ? 1 : 0.85}
                                dot={false}
                                activeDot={{ r: 4 }}
                                connectNulls
                                isAnimationActive={false}
                              />
                            ))}
                          </LineChart>
                        </ResponsiveContainer>
                      </div>
                    ) : (
                      <EmptyPanel title="No equity series found" description="This experiment did not return daily equity rows for the selected period." />
                    )}
                  </section>

                  <section className="ds-panel">
                    <SectionHeader
                      title="Strategy comparison"
                      aside={<span className="ds-panel__meta">{summaries.length} strategies · select a row</span>}
                    />
                    {summaries.length ? (
                      <div className="ds-table-scroll">
                        <table className="ds-table">
                          <thead><tr>
                            <th>Strategy</th>
                            <th className="is-number">Total Return</th>
                            <th className="is-number">Sharpe</th>
                            <th className="is-number">Max Drawdown</th>
                            <th className="is-number">Final Equity (USDT)</th>
                            <th className="is-number">Trades</th>
                          </tr></thead>
                          <tbody>
                            {summaries.map((row: SummaryRow) => {
                              const totalReturn = toFiniteNumber(row.total_return)
                              const returnTone = totalReturn == null ? '' : totalReturn < 0 ? styles.negative : styles.positive
                              return (
                              <tr
                                key={row.mode}
                                className={row.mode === mode ? 'is-selected' : ''}
                                onClick={() => setSelectedMode(row.mode)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    setSelectedMode(row.mode)
                                  }
                                }}
                                tabIndex={0}
                                aria-label={`Select ${labelFor(row.mode)} strategy`}
                              >
                                <td><span className={styles.strategyLabel}>
                                  <span className={styles.strategyMarker} style={{ background: STRATEGY_COLORS[row.mode] ?? '#5B6776' }} />
                                  {labelFor(row.mode)}
                                </span></td>
                                <td className={`is-number ${returnTone}`}>{formatPercent(row.total_return)}</td>
                                <td className="is-number">{formatSharpe(row.annualized_sharpe)}</td>
                                <td className="is-number">{formatPercent(row.max_drawdown)}</td>
                                <td className="is-number">{formatUSDT(row.ending_equity_usdt)}</td>
                                <td className="is-number">{row.fill_count ?? '—'}</td>
                              </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <EmptyPanel title="No strategy summary found" description="The selected experiment has no summary records." />
                    )}
                  </section>

                  <section className="ds-panel">
                    <SectionHeader
                      title="Historical simulated fills"
                      aside={<span className="ds-panel__meta">{filteredTrades.length} rows · {labelFor(mode)}</span>}
                    />
                    {filteredTrades.length ? (
                      <div className={`ds-table-scroll ${styles.fillsScroll}`}>
                        <table className="ds-table">
                          <thead><tr>
                            {tradeColumns.map((column) => {
                              const numeric = filteredTrades.some((trade) => toFiniteNumber(trade[column]) != null)
                              return (
                                <th key={column} className={numeric ? 'is-number' : undefined}>
                                  {column.replaceAll('_', ' ')}
                                </th>
                              )
                            })}
                          </tr></thead>
                          <tbody>
                            {filteredTrades.map((trade, index) => (
                              <tr key={`${index}-${tradeCell(trade.fill_date)}`}>
                                {tradeColumns.map((column) => {
                                  const numeric = toFiniteNumber(trade[column]) != null
                                  return (
                                    <td
                                      key={column}
                                      className={numeric ? 'is-number' : 'is-mono'}
                                      title={tradeCell(trade[column])}
                                    >{formattedTradeCell(trade[column], column)}</td>
                                  )
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <EmptyPanel title="No simulated fills for this strategy" description="Some strategies may have no fills during the selected backtest period." />
                    )}
                  </section>
                </>
              )}
            </>
          )}
            </>
          )}

          <footer className={styles.footer}>
            <span>5017 Research · Quant workspace</span>
            <a className={styles.streamlitLink} href="http://127.0.0.1:8501/" target="_blank" rel="noreferrer">
              Existing Streamlit dashboard <ExternalLink size={12} />
            </a>
            <span><CheckCircle2 size={13} /> {page === 'backtest'
              ? 'Manual backtest submission · No live trading'
              : page === 'blockchain'
                ? 'Manual local / B API verification · No registration transactions'
                : page === 'testnet'
                  ? 'Binance Spot Testnet · GET only · No orders'
                  : page === 'orders'
                    ? 'Testnet orders · Manual preview / reconcile · Explicit backend-gated confirmation'
                    : page === 'account'
                      ? 'Account auth · Neon or local SQLite · Marketplace deferred'
                      : 'Read-only FastAPI integration'}</span>
          </footer>
        </div>
      </main>
    </div>
  )
}
