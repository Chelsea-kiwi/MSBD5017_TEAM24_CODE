import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle, CheckCircle2, Database, RefreshCw,
  ShieldCheck, Store,
} from 'lucide-react'
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { MarketplaceListing, PublicStrategySummary } from './api'
import {
  formatPercent, formatSharpe, formatUSDT, getJson, labelFor,
  postJson, RSI14_MODE, STRATEGY_COLORS, toFiniteNumber,
} from './api'
import styles from './Marketplace.module.css'

type LoadStatus = 'loading' | 'ready' | 'error'
type VerifyStatus = 'idle' | 'verifying' | 'done' | 'error'

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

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
    return `${sign}${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`
  }
  return `${sign}${Math.round(abs)}`
}

function ListingCard({
  listing,
  onVerify,
  verifyState,
}: {
  listing: MarketplaceListing
  onVerify: (runId: string) => void
  verifyState: { id: string; status: VerifyStatus; result: Record<string, unknown> | null; error: string }
}) {
  const strategies = listing.public_report?.strategies ?? {}
  const modes = Object.keys(strategies).sort()
  const summaries = modes.map((mode) => strategies[mode].summary)
  const isRsiListing = (modes.length === 1 && modes[0] === RSI14_MODE) || listing.strategy_name === RSI14_MODE
  const listingTitle = isRsiListing ? labelFor(RSI14_MODE) : listing.strategy_name

  const chartData = useMemo(() => {
    const byDay = new Map<string, Record<string, string | number>>()
    for (const mode of modes) {
      for (const row of strategies[mode].daily_net_value ?? []) {
        if (!row?.date) continue
        const value = toFiniteNumber(row.equity_usdt)
        if (value == null) continue
        const day = String(row.date).slice(0, 10)
        const current = byDay.get(day) ?? { date: day }
        current[mode] = value
        byDay.set(day, current)
      }
    }
    return Array.from(byDay.values()).sort((a, b) =>
      String(a.date).localeCompare(String(b.date)),
    )
  }, [strategies, modes])

  const verifying = verifyState.id === listing.run_id && verifyState.status === 'verifying'
  const thisResult = verifyState.id === listing.run_id ? verifyState.result : null
  const thisError = verifyState.id === listing.run_id ? verifyState.error : ''

  const verified = thisResult?.status === 'VERIFIED'
  const mismatch = thisResult?.status === 'HASH_MISMATCH'
  const notFound = thisResult?.status === 'RECORD_NOT_FOUND'

  return (
    <section className="ds-panel">
      <div className="ds-panel__header">
        <div>
          <p className="ds-panel__eyebrow">{listing.provider}</p>
          <h2>{listingTitle}</h2>
          <p className={styles.listingMeta}>Run ID: {listing.run_id}</p>
        </div>
        <span className={verified ? 'ds-badge ds-badge--positive' : mismatch ? 'ds-badge ds-badge--negative' : 'ds-badge'}>
          {verified ? <CheckCircle2 size={16} /> : mismatch ? <AlertCircle size={16} /> : <Store size={16} />}
          {verified ? 'Verified' : mismatch ? 'Mismatch' : notFound ? 'Not on chain' : 'Listing'}
        </span>
      </div>

      {summaries.length ? (
        <div className="ds-table-scroll">
          <table className="ds-table">
            <thead>
              <tr>
                <th>Strategy</th>
                <th className="is-number">Total Return</th>
                <th className="is-number">Sharpe</th>
                <th className="is-number">Max Drawdown</th>
                <th className="is-number">Final Equity (USDT)</th>
              </tr>
            </thead>
            <tbody>
              {summaries.map((summary: PublicStrategySummary) => {
                const totalReturn = toFiniteNumber(summary.total_return)
                const tone = totalReturn == null ? '' : totalReturn < 0 ? styles.negative : styles.positive
                return (
                  <tr key={summary.mode}>
                    <td><span className={styles.strategyLabel}>
                      <span className={styles.strategyMarker} style={{ background: STRATEGY_COLORS[summary.mode] ?? '#5B6776' }} />
                      {labelFor(summary.mode)}
                    </span></td>
                    <td className={`is-number ${tone}`}>{formatPercent(summary.total_return)}</td>
                    <td className="is-number">{formatSharpe(summary.annualized_sharpe)}</td>
                    <td className="is-number">{formatPercent(summary.max_drawdown)}</td>
                    <td className="is-number">{formatUSDT(summary.ending_equity_usdt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {chartData.length ? (
        <div className={styles.chartContainer}>
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={chartData} margin={{ top: 12, right: 12, left: 0, bottom: 6 }}>
              <CartesianGrid stroke="#E6EAEF" strokeDasharray="0" vertical={false} />
              <XAxis dataKey="date" stroke="#C9D2DC" tickLine={false} axisLine={false}
                tick={{ fill: '#5B6776', fontSize: 11 }} tickFormatter={(v: string) => v.slice(5)} minTickGap={32} />
              <YAxis stroke="#C9D2DC" tickLine={false} axisLine={false} width={52} allowDecimals={false}
                tickCount={5} domain={([dMin, dMax]) => niceEquityDomain(dMin, dMax)}
                tick={{ fill: '#5B6776', fontSize: 11 }} tickFormatter={axisUSDT} />
              <Tooltip formatter={(value) => `${formatUSDT(value)} USDT`}
                contentStyle={{ background: '#FFFFFF', border: '1px solid #E6EAEF', borderRadius: 6, fontSize: 12 }} />
              <Legend verticalAlign="bottom" height={30} wrapperStyle={{ fontSize: 12 }} />
              {modes.map((mode) => (
                <Line key={mode} dataKey={mode} name={labelFor(mode)} type="linear"
                  stroke={STRATEGY_COLORS[mode] ?? '#5B6776'} strokeWidth={1.5} dot={false}
                  activeDot={{ r: 4 }} connectNulls isAnimationActive={false} />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
      ) : null}

      <div className={styles.cardFoot}>
        <code className={styles.hashText} title={listing.result_hash}>result_hash: {listing.result_hash}</code>
        <button className="ds-btn ds-btn--primary" type="button"
          disabled={verifying} onClick={() => onVerify(listing.run_id)}>
          {verifying ? <RefreshCw size={16} /> : <ShieldCheck size={16} />}
          {verifying ? 'Verifying…' : 'Verify on chain'}
        </button>
      </div>

      {thisResult && (
        <div className={`${styles.verifyResult} ${verified ? styles.verifyOk : styles.verifyBad}`}>
          <strong>{String(thisResult.status ?? '')}</strong>
          {verified
            ? <span>Public performance matches the on-chain result hash. Parameters stay hidden.</span>
            : mismatch
              ? <span>The published performance does not match the on-chain record.</span>
              : notFound
                ? <span>No on-chain record exists for this run ID.</span>
                : <span>Verification returned an unrecognized status.</span>}
          {thisResult.computed_hash ? <code>computed: {String(thisResult.computed_hash)}</code> : null}
          {thisResult.on_chain_hash ? <code>on-chain: {String(thisResult.on_chain_hash)}</code> : null}
        </div>
      )}
      {thisError && <div className={`ds-banner ds-banner--danger ${styles.inlineBanner}`} role="alert">{thisError}</div>}
    </section>
  )
}

export default function Marketplace() {
  const [listings, setListings] = useState<MarketplaceListing[]>([])
  const [status, setStatus] = useState<LoadStatus>('loading')
  const [error, setError] = useState('')
  const [verifyState, setVerifyState] = useState<{
    id: string; status: VerifyStatus; result: Record<string, unknown> | null; error: string
  }>({ id: '', status: 'idle', result: null, error: '' })

  const load = useCallback(() => {
    const controller = new AbortController()
    setStatus('loading')
    setError('')
    getJson<MarketplaceListing[]>('/marketplace/listings', controller.signal)
      .then((rows) => {
        if (!Array.isArray(rows)) throw new Error('The /marketplace/listings response is not a list.')
        setListings(rows)
        setStatus('ready')
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setListings([])
        setError(errorMessage(err))
        setStatus('error')
      })
    return () => controller.abort()
  }, [])

  useEffect(() => load(), [load])

  async function verify(runId: string) {
    setVerifyState({ id: runId, status: 'verifying', result: null, error: '' })
    try {
      const result = await postJson<Record<string, unknown>>(`/marketplace/listings/${encodeURIComponent(runId)}/verify`)
      setVerifyState({ id: runId, status: 'done', result, error: '' })
    } catch (err: unknown) {
      setVerifyState({ id: runId, status: 'error', result: null, error: errorMessage(err) })
    }
  }

  return (
    <div className={styles.root}>
      <header className="ds-page-header">
        <div>
          <h1>Strategy marketplace</h1>
          <p>Browse public listings and verify their on-chain fingerprints. Strategy parameters are never published.</p>
        </div>
        <button className="ds-btn ds-btn--secondary" type="button" onClick={load} disabled={status === 'loading'}>
          <RefreshCw size={16} /> Refresh
        </button>
      </header>

      <div className="ds-banner">
        Verifying a listing confirms its public performance matches the hash registered on chain. It does not reveal how the strategy works.
      </div>

      {status === 'loading' ? (
        <div className="ds-banner" role="status"><RefreshCw size={16} /> Loading marketplace listings…</div>
      ) : status === 'error' ? (
        <div className="ds-banner ds-banner--danger" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      ) : listings.length === 0 ? (
        <div className="ds-banner" role="status">
          <Database size={16} /> No listings yet. A provider must run a backtest and register it on chain first.
        </div>
      ) : (
        <div className={styles.grid}>
          {listings.map((listing) => (
            <ListingCard key={listing.run_id} listing={listing} onVerify={verify} verifyState={verifyState} />
          ))}
        </div>
      )}
    </div>
  )
}
