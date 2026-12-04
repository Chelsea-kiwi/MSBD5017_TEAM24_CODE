import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import {
  AlertTriangle, ArrowRight, BadgeCheck, CheckCircle2, ChevronDown,
  ClipboardCheck, Database, Info, KeyRound,
  LockKeyhole, RefreshCw, Search, ShoppingCart,
  XCircle,
} from 'lucide-react'
import type { RunRecord } from './api'
import { getJson } from './api'
import styles from './TradingOrders.module.css'

type LoadState = 'idle' | 'loading' | 'ready' | 'error'
type SymbolCode = 'BTCUSDT' | 'ETHUSDT'
type Stage2Info = {
  environment: string
  base_url: string
  submit_enabled: boolean
  quote_min_usdt: string
  quote_max_usdt: string
  preview_no_order: boolean
  db?: string
}
type Stage2Order = {
  intent_id: string
  created_at: number
  expires_at: number
  updated_at: number
  run_id: string | null
  symbol: string
  side: string
  order_type: string
  quote_usdt: string
  client_order_id: string
  status: string
  exchange_order_id: string | null
  executed_qty: string | null
  spent_quote_qty: string | null
  last_error: string | null
}
type PreviewOrder = Stage2Order & { preflight?: string }
type ConfirmGuard = {
  intent_id: string
  state: 'pending' | 'responded' | 'uncertain'
  saved_at: string
  exchange_order_id?: string | null
}
type Props = { completedRuns: RunRecord[] }

const TESTNET_HOST = 'https://testnet.binance.vision'
const CONFIRM_TEXT = 'CONFIRM TESTNET ORDER'
const GUARD_KEY = '5017_phase6_confirm_attempt_v1'
const LIST_LIMIT = 100
const ROW_PAGE_SIZE = 10

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function asString(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  return ''
}
function parseInfo(value: unknown): Stage2Info {
  if (!isRecord(value) || typeof value.submit_enabled !== 'boolean' ||
    typeof value.base_url !== 'string') {
    throw new Error('Unexpected GET /stage2/info response. Safety state is not reliable.')
  }
  return {
    environment: asString(value.environment),
    base_url: value.base_url,
    submit_enabled: value.submit_enabled,
    quote_min_usdt: asString(value.quote_min_usdt),
    quote_max_usdt: asString(value.quote_max_usdt),
    preview_no_order: value.preview_no_order === true,
    db: asString(value.db),
  }
}
function parseOrder(value: unknown): Stage2Order {
  if (!isRecord(value) || typeof value.intent_id !== 'string' ||
    typeof value.symbol !== 'string' || typeof value.status !== 'string') {
    throw new Error('Unexpected order record from Stage 2 backend.')
  }
  const unix = (key: string): number => {
    const number = Number(value[key])
    return Number.isFinite(number) ? number : 0
  }
  return {
    intent_id: value.intent_id,
    created_at: unix('created_at'),
    expires_at: unix('expires_at'),
    updated_at: unix('updated_at'),
    run_id: value.run_id == null ? null : asString(value.run_id),
    symbol: value.symbol,
    side: asString(value.side),
    order_type: asString(value.order_type),
    quote_usdt: asString(value.quote_usdt),
    client_order_id: asString(value.client_order_id),
    status: value.status,
    exchange_order_id: value.exchange_order_id == null ? null : asString(value.exchange_order_id),
    executed_qty: value.executed_qty == null ? null : asString(value.executed_qty),
    spent_quote_qty: value.spent_quote_qty == null ? null : asString(value.spent_quote_qty),
    last_error: value.last_error == null ? null : asString(value.last_error),
  }
}
function parsePreview(value: unknown): PreviewOrder {
  const record = parseOrder(value)
  if (record.status !== 'PREPARED') throw new Error(`Preview did not return PREPARED status: ${record.status}`)
  const preflight = isRecord(value) ? asString(value.preflight) : ''
  return { ...record, preflight }
}
function utcTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—'
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime()) ? '—' : `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}
function display(value: string | null | undefined): string {
  return value && value.trim() ? value : '—'
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
async function errorFromResponse(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json()
    if (isRecord(body) && body.detail !== undefined) {
      return typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)
    }
  } catch { /* Keep HTTP status if body is not JSON. */ }
  return `HTTP ${response.status} ${response.statusText}`
}
async function postOnce(path: string, body?: Record<string, unknown>, timeoutMs = 22000): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`/api${path}`, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(await errorFromResponse(response))
    return await response.json()
  } catch (error: unknown) {
    if (controller.signal.aborted) {
      throw new Error('Request timed out. The server may still have processed it; check SQLite history before proceeding.')
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}
function loadGuard(): ConfirmGuard | null {
  try {
    const raw = sessionStorage.getItem(GUARD_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && typeof parsed.intent_id === 'string' &&
      (parsed.state === 'pending' || parsed.state === 'responded' || parsed.state === 'uncertain')) {
      return {
        intent_id: parsed.intent_id,
        state: parsed.state,
        saved_at: asString(parsed.saved_at),
        exchange_order_id: asString(parsed.exchange_order_id) || null,
      }
    }
  } catch { /* Browser might restrict session storage. */ }
  return null
}
function saveGuard(value: ConfirmGuard | null): void {
  try {
    if (value) sessionStorage.setItem(GUARD_KEY, JSON.stringify(value))
    else sessionStorage.removeItem(GUARD_KEY)
  } catch { /* In-memory guard still prevents double-click within this page. */ }
}
function statusToneClass(status: string): string {
  switch (status.toUpperCase()) {
    case 'FILLED': return styles.statusFilled
    case 'PREPARED': return styles.statusPrepared
    case 'UNKNOWN':
    case 'SUBMITTING': return styles.statusUnknown
    case 'REJECTED':
    case 'CANCELED':
    case 'EXPIRED': return styles.statusError
    default: return styles.statusOther
  }
}
function InfoPanel({ title, text, kind = 'normal' }: {
  title: string
  text: string
  kind?: 'normal' | 'warning' | 'error' | 'success'
}) {
  const Icon = kind === 'error' ? XCircle : kind === 'warning' ? AlertTriangle : kind === 'success' ? CheckCircle2 : Info
  if (kind === 'error') {
    return (
      <div className={`ds-banner ds-banner--danger ${styles.inlineBanner}`} role="alert">
        <Icon size={16} aria-hidden="true" />
        <div><strong>{title}</strong><p>{text}</p></div>
      </div>
    )
  }
  return (
    <div
      className={`${styles.message} ${kind === 'warning' ? styles.warningMessage : kind === 'success' ? styles.successMessage : ''}`}
      role="status"
    >
      <Icon size={16} aria-hidden="true" />
      <div><strong>{title}</strong><p>{text}</p></div>
    </div>
  )
}
function StatusCard({ label, value, description, positive = false }: {
  label: string; value: string; description: string; positive?: boolean
}) {
  return (
    <div className={styles.statusCard}>
      <span>{label}</span>
      <strong className={positive ? styles.green : ''}>{value}</strong>
      <small>{description}</small>
    </div>
  )
}

export default function TradingOrders({ completedRuns }: Props) {
  const [info, setInfo] = useState<Stage2Info | null>(null)
  const [infoState, setInfoState] = useState<LoadState>('loading')
  const [infoError, setInfoError] = useState('')
  const [orders, setOrders] = useState<Stage2Order[]>([])
  const [ordersState, setOrdersState] = useState<LoadState>('loading')
  const [ordersError, setOrdersError] = useState('')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('ALL')
  const [rowPage, setRowPage] = useState(1)
  const [selectedIntentId, setSelectedIntentId] = useState<string | null>(null)
  const [reconcileChecked, setReconcileChecked] = useState(false)
  const [reconcileLoading, setReconcileLoading] = useState(false)
  const [reconcileMessage, setReconcileMessage] = useState('')
  const [reconcileError, setReconcileError] = useState('')
  const [symbol, setSymbol] = useState<SymbolCode>('BTCUSDT')
  const [quoteUsdt, setQuoteUsdt] = useState('10.00')
  const [relatedRunId, setRelatedRunId] = useState('')
  const [previewAcknowledged, setPreviewAcknowledged] = useState(false)
  const [previewState, setPreviewState] = useState<LoadState>('idle')
  const [preview, setPreview] = useState<PreviewOrder | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [confirmChecked, setConfirmChecked] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [confirmLoading, setConfirmLoading] = useState(false)
  const [confirmError, setConfirmError] = useState('')
  const [confirmedOrder, setConfirmedOrder] = useState<Stage2Order | null>(null)
  const [guard, setGuard] = useState<ConfirmGuard | null>(() => loadGuard())
  const [unlockChecked, setUnlockChecked] = useState(false)
  const previewInflight = useRef(false)
  const confirmInflight = useRef(false)
  const reconcileInflight = useRef(false)

  async function loadInfo(): Promise<void> {
    setInfoState('loading')
    setInfoError('')
    setInfo(null)
    try {
      const value = parseInfo(await getJson<unknown>('/stage2/info'))
      setInfo(value)
      setInfoState('ready')
    } catch (error: unknown) {
      setInfoError(errorText(error))
      setInfoState('error')
    }
  }
  async function loadOrders(): Promise<void> {
    setOrdersState('loading')
    setOrdersError('')
    try {
      const data = await getJson<unknown>(`/stage2/orders?limit=${LIST_LIMIT}`)
      if (!Array.isArray(data)) throw new Error('Unexpected /stage2/orders response: expected list.')
      const parsed = data.map((value) => parseOrder(value))
      setOrders(parsed)
      setOrdersState('ready')
    } catch (error: unknown) {
      setOrdersError(errorText(error))
      setOrdersState('error')
    }
  }
  useEffect(() => {
    // Auto-load only local GET endpoints. No preview, reconciliation, or order submission is automatic.
    void loadInfo()
    void loadOrders()
  }, [])

  const safeTestnet = infoState === 'ready' && info?.base_url === TESTNET_HOST && info.preview_no_order === true
  const submissionEnabled = safeTestnet && info?.submit_enabled === true
  const selectedOrder = orders.find((order) => order.intent_id === selectedIntentId) ?? null
  const orderStatuses = useMemo(() => [...new Set(orders.map((item) => item.status))].sort(), [orders])
  const matchingOrders = useMemo(() => {
    const text = search.trim().toLowerCase()
    return orders.filter((order) => {
      if (filter !== 'ALL' && order.status !== filter) return false
      if (!text) return true
      return [order.intent_id, order.client_order_id, order.exchange_order_id ?? '',
        order.symbol, order.status, order.run_id ?? ''].some((v) => v.toLowerCase().includes(text))
    })
  }, [orders, search, filter])
  const totalPages = Math.max(1, Math.ceil(matchingOrders.length / ROW_PAGE_SIZE))
  const effectivePage = Math.min(rowPage, totalPages)
  const pageRows = matchingOrders.slice((effectivePage - 1) * ROW_PAGE_SIZE, effectivePage * ROW_PAGE_SIZE)
  const filled = orders.filter((order) => order.status === 'FILLED').length
  const unresolved = orders.filter((order) => ['UNKNOWN', 'SUBMITTING'].includes(order.status)).length
  const previewValid = !!preview && preview.status === 'PREPARED' && preview.expires_at > Math.floor(Date.now() / 1000)
  const amountPattern = /^\d+(?:\.\d{1,2})?$/
  const validAmount = amountPattern.test(quoteUsdt) && Number.isFinite(Number(quoteUsdt)) &&
    Number(quoteUsdt) >= Number(info?.quote_min_usdt ?? '6') &&
    Number(quoteUsdt) <= Number(info?.quote_max_usdt ?? '20')
  const validRun = !relatedRunId || completedRuns.some((run) => run.run_id === relatedRunId)
  const canPreview = safeTestnet && validAmount && validRun && previewAcknowledged &&
    previewState === 'idle' && !previewInflight.current
  const canConfirm = submissionEnabled && previewValid && !!preview && !guard && !confirmInflight.current &&
    !confirmLoading && confirmChecked && confirmText === CONFIRM_TEXT

  async function reconcile(): Promise<void> {
    if (!selectedOrder || selectedOrder.status === 'PREPARED' || !safeTestnet ||
      !reconcileChecked || reconcileInflight.current || confirmInflight.current || confirmLoading) return
    const intentId = selectedOrder.intent_id
    reconcileInflight.current = true
    setReconcileLoading(true)
    setReconcileMessage('')
    setReconcileError('')
    try {
      const updated = parseOrder(await postOnce(`/stage2/orders/${encodeURIComponent(intentId)}/refresh`, undefined, 25000))
      setReconcileMessage(`Exchange status retrieved: ${updated.status}. The local SQLite record was updated; no order was submitted.`)
      setReconcileChecked(false)
      await loadOrders()
    } catch (error: unknown) {
      setReconcileError(`Could not safely reconcile order ${intentId}: ${errorText(error)}. No automatic retry was attempted.`)
    } finally {
      reconcileInflight.current = false
      setReconcileLoading(false)
    }
  }

  async function requestPreview(): Promise<void> {
    if (!canPreview || previewInflight.current) return
    previewInflight.current = true
    setPreviewState('loading')
    setPreviewError('')
    setConfirmError('')
    try {
      const body: Record<string, unknown> = {
        symbol, quote_usdt: quoteUsdt,
        run_id: relatedRunId || null,
      }
      const order = parsePreview(await postOnce('/stage2/preview', body, 26000))
      setPreview(order)
      setPreviewState('ready')
      setPreviewAcknowledged(false)
      await loadOrders()
    } catch (error: unknown) {
      // A lost response can still mean a PREPARED intent was written in SQLite.
      // We do not automatically retry or restore a possibly stale preflight.
      setPreviewState('error')
      setPreviewError(`${errorText(error)} Check the saved order history before preparing another intent.`)
      await loadOrders()
    } finally {
      previewInflight.current = false
    }
  }

  function resetPreview(): void {
    if (previewInflight.current || confirmInflight.current || confirmLoading) return
    setPreview(null)
    setPreviewState('idle')
    setPreviewAcknowledged(false)
    setConfirmChecked(false)
    setConfirmText('')
    setPreviewError('')
    setConfirmError('')
    setConfirmedOrder(null)
  }

  async function confirmOnce(): Promise<void> {
    if (!canConfirm || !preview || confirmInflight.current) return
    // Fail closed on stale info, new release, browser clock expiry, or missing manual phrase.
    if (preview.expires_at <= Math.floor(Date.now() / 1000)) return
    confirmInflight.current = true
    const intentId = preview.intent_id
    const pending: ConfirmGuard = { intent_id: intentId, state: 'pending', saved_at: new Date().toISOString() }
    setGuard(pending)
    saveGuard(pending)
    setConfirmLoading(true)
    setConfirmError('')
    setConfirmedOrder(null)
    setConfirmChecked(false)
    try {
      // Re-check the backend's allowlist and explicit order switch immediately before the signed POST.
      const fresh = parseInfo(await getJson<unknown>('/stage2/info'))
      setInfo(fresh)
      setInfoState('ready')
      if (fresh.base_url !== TESTNET_HOST || fresh.preview_no_order !== true || fresh.submit_enabled !== true) {
        throw new Error('The backend did not confirm an enabled, testnet-only order submission environment.')
      }
      const result = parseOrder(await postOnce('/stage2/confirm', {
        intent_id: intentId,
        confirmation: CONFIRM_TEXT,
      }, 30000))
      const finished: ConfirmGuard = {
        intent_id: intentId, state: 'responded', saved_at: pending.saved_at,
        exchange_order_id: result.exchange_order_id,
      }
      setGuard(finished)
      saveGuard(finished)
      setConfirmedOrder(result)
      await loadOrders()
    } catch (error: unknown) {
      // A signed POST can succeed server-side even if the response was lost.
      // Keep the guard until the user inspects SQLite history; never retry automatically.
      const uncertain: ConfirmGuard = { ...pending, state: 'uncertain' }
      setGuard(uncertain)
      saveGuard(uncertain)
      setConfirmError(`Submission state is uncertain or blocked: ${errorText(error)}. Inspect SQLite order history and reconcile by client order ID; DO NOT click Confirm again.`)
      await loadOrders()
    } finally {
      confirmInflight.current = false
      setConfirmLoading(false)
    }
  }

  function unlockAfterHistoryReview(): void {
    if (!unlockChecked || confirmInflight.current || confirmLoading || ordersState !== 'ready') return
    setGuard(null)
    saveGuard(null)
    setUnlockChecked(false)
    resetPreview()
  }

  return (
    <div className={styles.root}>
      <header className="ds-page-header">
        <div>
          <h1>Trading & orders</h1>
          <p>Inspect saved Spot Testnet orders, reconcile exchange status and prepare tightly controlled manual demo requests.</p>
        </div>
        <span className="ds-badge"><LockKeyhole size={16} /> Testnet only</span>
      </header>

      <div className="ds-banner">
        Live trading is not supported. No historical backtest fills are automatically sent to Binance.
        The order submission switch is controlled exclusively by your local FastAPI environment.
      </div>

      <section className={styles.summaryGrid} aria-label="Trading and orders summary">
        <StatusCard label="Saved order records" value={ordersState === 'ready' ? String(orders.length) : '—'} description="SQLite, latest 100" />
        <StatusCard label="Filled testnet orders" value={ordersState === 'ready' ? String(filled) : '—'} description="Testnet exchange executions" positive={filled > 0} />
        <StatusCard label="Unresolved records" value={ordersState === 'ready' ? String(unresolved) : '—'} description="UNKNOWN or SUBMITTING" />
        <StatusCard
          label="Order submission switch"
          value={infoState === 'ready' ? info?.submit_enabled ? 'ENABLED' : 'DISABLED' : 'UNKNOWN'}
          description="GET /stage2/info, backend-controlled"
          positive={infoState === 'ready' && info?.submit_enabled === false}
        />
      </section>

      <section className="ds-panel">
        <div className="ds-panel__header">
          <div><h2>Stage 2 environment</h2></div>
          <button type="button" className="ds-btn ds-btn--secondary" onClick={() => void loadInfo()} disabled={infoState === 'loading'}>
            <RefreshCw size={16} /> Refresh safety status
          </button>
        </div>
        <div className={styles.environmentGrid}>
          <div><span>API host</span><code>{info?.base_url ?? 'Not verified'}</code></div>
          <div><span>Demo spend limits</span><strong>{info?.quote_min_usdt ?? '—'}–{info?.quote_max_usdt ?? '—'} USDT</strong></div>
          <div><span>Preview / order test</span><strong>{info?.preview_no_order === true ? 'No exchange order' : 'Unverified'}</strong></div>
          <div>
            <span>Order submission</span>
            <strong className={info?.submit_enabled === true ? styles.attention : styles.green}>
              {infoState === 'ready' ? info?.submit_enabled ? 'Enabled by backend' : 'Disabled by backend' : 'Unknown'}
            </strong>
          </div>
        </div>
        {infoState === 'error' && <InfoPanel title="Cannot verify Stage 2 safety state" text={infoError} kind="error" />}
        {infoState === 'loading' && <div className={`ds-banner ${styles.inlineBanner}`} role="status">Checking backend safety settings…</div>}
        {infoState === 'ready' && !safeTestnet && (
          <InfoPanel
            title="Unsafe or unexpected Stage 2 configuration"
            text="This UI blocks preview and status reconciliation unless the backend reports the official Spot Testnet host and a no-order preview capability."
            kind="error"
          />
        )}
        {safeTestnet && info?.submit_enabled === false && (
          <InfoPanel
            title="Safety switch is OFF"
            text="You can inspect order history, reconcile prior orders, and run safe preflights. Actual testnet order submission remains disabled."
            kind="success"
          />
        )}
        {safeTestnet && info?.submit_enabled === true && (
          <InfoPanel
            title="Advanced testnet submission enabled"
            text="This is controlled by the backend, not the React page. An actual virtual testnet BUY still requires a fresh preview, a manual checkbox, and the exact confirmation phrase."
            kind="warning"
          />
        )}
      </section>

      <section className="ds-panel">
        <div className="ds-panel__header">
          <div><h2>SQLite testnet order history</h2></div>
          <button type="button" className="ds-btn ds-btn--secondary" onClick={() => void loadOrders()} disabled={ordersState === 'loading'}>
            <RefreshCw size={16} /> Refresh records
          </button>
        </div>
        <div className={styles.toolbar}>
          <label className={`ds-control ${styles.searchControl}`}>
            <Search size={16} aria-hidden="true" />
            <span className={styles.visuallyHidden}>Search order history</span>
            <input
              value={search}
              onChange={(e: ChangeEvent<HTMLInputElement>) => { setSearch(e.target.value); setRowPage(1) }}
              placeholder="Search intent ID, symbol or order ID"
              type="search"
            />
          </label>
          <label className={`ds-control ${styles.filterControl}`}>
            <span className={styles.visuallyHidden}>Filter order status</span>
            <select value={filter} onChange={(e: ChangeEvent<HTMLSelectElement>) => { setFilter(e.target.value); setRowPage(1) }}>
              <option value="ALL">All statuses</option>
              {orderStatuses.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
            <ChevronDown size={16} aria-hidden="true" />
          </label>
          <span className={styles.resultsCount}>{matchingOrders.length} shown of {orders.length} loaded</span>
        </div>
        {ordersState === 'loading' && <div className={styles.emptyState}>Loading saved testnet orders…</div>}
        {ordersState === 'error' && <InfoPanel title="Unable to read order history" text={ordersError} kind="error" />}
        {ordersState === 'ready' && matchingOrders.length === 0 && (
          <div className={styles.emptyState}>
            <Database size={16} />
            <strong>No matching testnet records</strong>
            <p>The SQLite journal is empty or the current search filters returned no rows.</p>
          </div>
        )}
        {ordersState === 'ready' && pageRows.length > 0 && (
          <div className={`ds-table-scroll ${styles.tableScroll}`}>
            <table className={`ds-table ${styles.ordersTable}`}>
              <thead>
                <tr>
                  <th>Created (UTC)</th>
                  <th>Symbol / Side</th>
                  <th className="is-number">Quoted USDT</th>
                  <th>Status</th>
                  <th>Exchange Order ID</th>
                  <th>Run reference</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((order) => (
                  <tr key={order.intent_id} className={selectedIntentId === order.intent_id ? 'is-selected' : ''}>
                    <td className={`is-mono ${styles.dateCell}`}>{utcTimestamp(order.created_at)}</td>
                    <td>
                      <strong>{order.symbol}</strong>
                      <span className={styles.side}>{order.side} · {order.order_type}</span>
                    </td>
                    <td className="is-number">{order.quote_usdt}</td>
                    <td><span className={`${styles.statusPill} ${statusToneClass(order.status)}`}>{order.status}</span></td>
                    <td className="is-mono">{display(order.exchange_order_id)}</td>
                    <td className="is-mono">{display(order.run_id)}</td>
                    <td>
                      <button
                        type="button"
                        className="ds-btn ds-btn--ghost"
                        onClick={() => {
                          setSelectedIntentId((prev) => prev === order.intent_id ? null : order.intent_id)
                          setReconcileChecked(false)
                          setReconcileError('')
                          setReconcileMessage('')
                        }}
                      >
                        {selectedIntentId === order.intent_id ? 'Hide' : 'Inspect'} <ArrowRight size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {ordersState === 'ready' && totalPages > 1 && (
          <div className={styles.pager}>
            <button type="button" className="ds-btn ds-btn--secondary" disabled={effectivePage <= 1} onClick={() => setRowPage((n) => n - 1)}>Previous</button>
            <span>Page {effectivePage} / {totalPages}</span>
            <button type="button" className="ds-btn ds-btn--secondary" disabled={effectivePage >= totalPages} onClick={() => setRowPage((n) => n + 1)}>Next</button>
          </div>
        )}
        <div className="ds-panel__footer">
          Saved records from `c_data/spot_testnet_orders.sqlite3`. These are separate from historical Backtrader fills.
        </div>
      </section>

      {selectedOrder && (
        <section className="ds-panel">
          <div className="ds-panel__header">
            <div><h2>Order inspection and reconciliation</h2></div>
            <button type="button" className="ds-btn ds-btn--ghost" onClick={() => setSelectedIntentId(null)}>Close details</button>
          </div>
          <div className={styles.detailGrid}>
            {([
              ['Intent ID', selectedOrder.intent_id],
              ['Client order ID', selectedOrder.client_order_id],
              ['Exchange order ID', display(selectedOrder.exchange_order_id)],
              ['Exchange status', selectedOrder.status],
              ['Symbol · Side · Type', `${selectedOrder.symbol} · ${selectedOrder.side} · ${selectedOrder.order_type}`],
              ['Quoted USDT', selectedOrder.quote_usdt],
              ['Executed quantity', display(selectedOrder.executed_qty)],
              ['Spent quote quantity', display(selectedOrder.spent_quote_qty)],
              ['Run ID (reference only)', display(selectedOrder.run_id)],
              ['Last updated (UTC)', utcTimestamp(selectedOrder.updated_at)],
            ] as Array<[string, string]>).map(([name, value]) => (
              <div key={name}><span>{name}</span><strong title={value}>{value}</strong></div>
            ))}
          </div>
          {selectedOrder.last_error && <InfoPanel kind="warning" title="Last stored exchange error" text={selectedOrder.last_error} />}
          <div className={styles.reconcileBox}>
            <h3><RefreshCw size={16} /> Manual exchange-status reconciliation</h3>
            <p>
              This action calls the backend POST <code>/stage2/orders/:intent_id/refresh</code>.
              The backend only queries the matching exchange order by its client ID and updates local SQLite. It does not create a BUY order.
            </p>
            {selectedOrder.status === 'PREPARED' ? (
              <div className={styles.subtleNotice}>PREPARED is only a safe preview; it has not been submitted, so exchange reconciliation is unavailable.</div>
            ) : (
              <>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={reconcileChecked}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => setReconcileChecked(e.target.checked)}
                    disabled={!safeTestnet || reconcileLoading || confirmLoading}
                  />
                  <span>I want to check this existing order on Binance Spot Testnet and update its local status.</span>
                </label>
                <button
                  className="ds-btn ds-btn--secondary"
                  type="button"
                  disabled={!safeTestnet || !reconcileChecked || reconcileLoading || confirmLoading}
                  onClick={() => void reconcile()}
                >
                  <RefreshCw size={16} /> {reconcileLoading ? 'Reconciling…' : 'Query exchange status / Reconcile'}
                </button>
              </>
            )}
            {reconcileMessage && <InfoPanel kind="success" title="Reconciliation complete" text={reconcileMessage} />}
            {reconcileError && <InfoPanel kind="error" title="Reconciliation failed" text={reconcileError} />}
          </div>
        </section>
      )}

      <section className="ds-panel">
        <div className="ds-panel__header">
          <div>
            <p className="ds-panel__eyebrow">Manual demo · Step 01</p>
            <h2>Safe order preview</h2>
          </div>
          <span className="ds-badge"><ClipboardCheck size={16} /> No exchange order placed</span>
        </div>
        <div className={styles.sectionBody}>
          <p className={styles.muted}>
            A preview calls Binance Testnet `/api/v3/order/test` through FastAPI and creates a local SQLite PREPARED intent.
            It does not place an exchange order. We never use historical backtest fills to generate requests.
          </p>
          <div className={styles.formGrid}>
            <label className="ds-field">
              <span>Trading pair</span>
              <span className="ds-control">
                <select value={symbol} disabled={previewState !== 'idle'} onChange={(e: ChangeEvent<HTMLSelectElement>) => setSymbol(e.target.value as SymbolCode)}>
                  <option value="BTCUSDT">BTCUSDT</option>
                  <option value="ETHUSDT">ETHUSDT</option>
                </select>
                <ChevronDown size={16} aria-hidden="true" />
              </span>
            </label>
            <label className="ds-field">
              <span>Virtual USDT to spend</span>
              <span className="ds-control">
                <input
                  type="text"
                  inputMode="decimal"
                  value={quoteUsdt}
                  disabled={previewState !== 'idle'}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setQuoteUsdt(e.target.value)}
                  placeholder="10.00"
                />
              </span>
              <small className={styles.hint}>Allowed: {info?.quote_min_usdt ?? '6.00'} to {info?.quote_max_usdt ?? '20.00'} USDT, up to 2 decimals</small>
            </label>
            <label className={`ds-field ${styles.fullField}`}>
              <span>Related backtest run ID, optional</span>
              <span className="ds-control">
                <select value={relatedRunId} disabled={previewState !== 'idle'} onChange={(e: ChangeEvent<HTMLSelectElement>) => setRelatedRunId(e.target.value)}>
                  <option value="">No linked experiment</option>
                  {completedRuns.map((run) => <option key={run.run_id} value={run.run_id}>{run.run_id}</option>)}
                </select>
                <ChevronDown size={16} aria-hidden="true" />
              </span>
              <small className={styles.hint}>Reference only, not used to place historical trades.</small>
            </label>
          </div>
          <label className={styles.checkLabel}>
            <input
              type="checkbox"
              checked={previewAcknowledged}
              disabled={!safeTestnet || previewState !== 'idle'}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setPreviewAcknowledged(e.target.checked)}
            />
            <span>I understand this creates a saved testnet preview intent in SQLite but places no exchange order.</span>
          </label>
          <div className={styles.actionRow}>
            <button type="button" className="ds-btn ds-btn--primary" disabled={!canPreview} onClick={() => void requestPreview()}>
              <ClipboardCheck size={16} /> {previewState === 'loading' ? 'Checking…' : 'Preview using /order/test'}
            </button>
            {previewState !== 'idle' && (
              <button type="button" className="ds-btn ds-btn--ghost" disabled={previewState === 'loading' || confirmLoading} onClick={resetPreview}>
                Clear preview form
              </button>
            )}
          </div>
          {!validAmount && <p className={styles.fieldWarning}>Enter an amount within the backend&apos;s demo limits using at most two decimal places.</p>}
          {!safeTestnet && <p className={styles.fieldWarning}>Preview unavailable until the Stage 2 safety configuration confirms the official Testnet host and a no-order preflight.</p>}
          {previewError && <InfoPanel kind="error" title="Preview did not complete" text={previewError} />}
          {preview && (
            <div className={styles.previewSuccess}>
              <div><BadgeCheck size={16} /><strong>Preview passed. No order placed</strong></div>
              <p>{preview.preflight || 'The backend returned a PREPARED intent.'}</p>
              <dl>
                <div><dt>Intent ID</dt><dd>{preview.intent_id}</dd></div>
                <div><dt>Pair · BUY MARKET</dt><dd>{preview.symbol}</dd></div>
                <div><dt>Virtual amount</dt><dd>{preview.quote_usdt} USDT</dd></div>
                <div><dt>Expires (UTC)</dt><dd>{utcTimestamp(preview.expires_at)}</dd></div>
              </dl>
            </div>
          )}
        </div>
      </section>

      <section className="ds-panel">
        <div className="ds-panel__header">
          <div>
            <p className="ds-panel__eyebrow">Manual demo · Step 02 · Advanced</p>
            <h2>Submit one TESTNET order</h2>
          </div>
          <span className="ds-badge ds-badge--warning"><LockKeyhole size={16} /> Backend-gated</span>
        </div>
        <div className={styles.sectionBody}>
          <InfoPanel
            kind={submissionEnabled ? 'warning' : 'normal'}
            title={submissionEnabled ? 'Testnet order submission is enabled by the backend' : 'Testnet order submission is disabled'}
            text={submissionEnabled
              ? 'Only a fresh PREPARED intent can be confirmed. This action will create ONE virtual Spot Testnet MARKET BUY; it does not use real funds.'
              : 'Keep ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION=0 for UI acceptance. No React control can turn this backend switch on.'}
          />
          {preview && (
            <div className={styles.previewStatusRow}>
              <span>Selected preview: <code>{preview.intent_id}</code></span>
              <span>{previewValid ? 'Within its 10-minute validity window' : 'Expired or invalid · create a new preview'}</span>
            </div>
          )}
          <label className={styles.checkLabel}>
            <input
              type="checkbox"
              checked={confirmChecked}
              disabled={!submissionEnabled || !previewValid || !!guard || confirmLoading}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setConfirmChecked(e.target.checked)}
            />
            <span>I checked the symbol and amount. I expressly authorize one Binance Spot Testnet demo BUY.</span>
          </label>
          <label className="ds-field">
            <span>Type the exact confirmation phrase</span>
            <span className="ds-control">
              <input
                value={confirmText}
                disabled={!submissionEnabled || !previewValid || !!guard || confirmLoading}
                placeholder="Type the confirmation phrase"
                autoComplete="off"
                onChange={(e: ChangeEvent<HTMLInputElement>) => setConfirmText(e.target.value)}
              />
            </span>
            <small className={styles.hint}><code>{CONFIRM_TEXT}</code> · This phrase is checked exactly by the FastAPI backend.</small>
          </label>
          <button type="button" className={`ds-btn ds-btn--danger ${styles.submitGap}`} disabled={!canConfirm} onClick={() => void confirmOnce()}>
            <ShoppingCart size={16} /> {confirmLoading ? 'Submitting testnet order…' : 'Submit ONE TESTNET demo BUY'}
          </button>
          {confirmedOrder && (
            <InfoPanel
              kind="success"
              title={`Exchange response: ${confirmedOrder.status}`}
              text={`Intent ${confirmedOrder.intent_id} · Exchange Order ID ${display(confirmedOrder.exchange_order_id)} · Filled ${display(confirmedOrder.executed_qty)}. Check SQLite history and reconcile if needed.`}
            />
          )}
          {confirmError && <InfoPanel kind="error" title="Do not retry this intent" text={confirmError} />}
          {guard && (
            <div className={styles.guardBox}>
              <strong><KeyRound size={16} /> Submission attempt locked</strong>
              <p>Intent ID: <code>{guard.intent_id}</code>. Guard status: <strong>{guard.state}</strong>. This browser tab will not send a second confirmation automatically or on accidental re-click.</p>
              <p>Check the SQLite order journal and reconcile as necessary before considering another preview. A missing response is not proof that no order was placed.</p>
              <label className={styles.checkLabel}>
                <input
                  type="checkbox"
                  checked={unlockChecked}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setUnlockChecked(e.target.checked)}
                  disabled={confirmLoading}
                />
                <span>I inspected the saved order history and understand a prior request may already have executed.</span>
              </label>
              <button
                type="button"
                className="ds-btn ds-btn--secondary"
                disabled={!unlockChecked || confirmLoading || ordersState !== 'ready'}
                onClick={unlockAfterHistoryReview}
              >
                Unlock a NEW manual attempt
              </button>
            </div>
          )}
        </div>
        <div className="ds-panel__footer">
          The Stage 2 backend enforces single-use intent IDs and does not automatically retry ambiguous Binance requests.
          This UI does not bypass that protection. All amounts are virtual Testnet assets.
        </div>
      </section>
    </div>
  )
}
