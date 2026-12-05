import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle, CheckCircle2, RefreshCw, ShieldCheck, Store,
} from 'lucide-react'
import {
  CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts'
import {
  formatPercent, formatSharpe, formatUSDT, getJson, labelFor, postJson,
  STRATEGY_COLORS, toFiniteNumber,
} from './api'
import type { EquityRow, SummaryRow } from './api'
import styles from './Marketplace.module.css'

type Listing = {
  run_id: string
  provider?: string | null
  strategy_name?: string | null
  source?: string | null
  created_at?: string | null
  registered?: boolean | null
  result_hash?: string | null
  strategy_commitment?: string | null
  summary: SummaryRow[]
  has_commitment?: boolean
}

type ListingDetail = Listing & {
  equity: EquityRow[]
  note?: string
  private_fields_hidden?: boolean
}

type VerifyResult = {
  run_id: string
  computed_public_hash: string
  stored_result_hash?: string | null
  strategy_commitment?: string | null
  local_status: string
  chain?: { status?: string; on_chain_hash?: string | null } | null
  note?: string
}

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

function bestSummary(summary: SummaryRow[]): SummaryRow | null {
  let best: SummaryRow | null = null
  let bestReturn = Number.NEGATIVE_INFINITY
  for (const row of summary) {
    const value = toFiniteNumber(row.total_return)
    if (value == null) continue
    if (value > bestReturn) {
      bestReturn = value
      best = row
    }
  }
  return best ?? summary[0] ?? null
}

function stallTitle(listing: Listing): string {
  if (listing.strategy_name && !listing.strategy_name.includes(',')) {
    return listing.strategy_name
  }
  const best = bestSummary(listing.summary)
  if (best?.mode) return labelFor(String(best.mode))
  if (listing.summary.length > 1) return `${listing.summary.length} strategies`
  return listing.source?.replace(/^Teammate marketplace listing\s*/i, '') || 'Strategy stall'
}

export default function Marketplace() {
  const [listings, setListings] = useState<Listing[]>([])
  const [listState, setListState] = useState<LoadState>('loading')
  const [listError, setListError] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<ListingDetail | null>(null)
  const [detailState, setDetailState] = useState<LoadState>('idle')
  const [detailError, setDetailError] = useState('')
  const [verify, setVerify] = useState<VerifyResult | null>(null)
  const [verifyBusy, setVerifyBusy] = useState(false)
  const [verifyError, setVerifyError] = useState('')

  async function loadListings() {
    setListState('loading')
    setListError('')
    try {
      const rows = await getJson<Listing[]>('/marketplace/listings')
      const list = Array.isArray(rows) ? rows : []
      setListings(list)
      setSelectedId((previous) =>
        list.some((row) => row.run_id === previous) ? previous : (list[0]?.run_id ?? ''),
      )
      setListState('ready')
    } catch (error: unknown) {
      setListings([])
      setListError(error instanceof Error ? error.message : String(error))
      setListState('error')
    }
  }

  useEffect(() => {
    void loadListings()
  }, [])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      setDetailState('idle')
      setVerify(null)
      return
    }
    const controller = new AbortController()
    setDetailState('loading')
    setDetailError('')
    setVerify(null)
    getJson<ListingDetail>(`/marketplace/listings/${encodeURIComponent(selectedId)}`, controller.signal)
      .then((value) => {
        setDetail(value)
        setDetailState('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setDetail(null)
        setDetailError(error instanceof Error ? error.message : String(error))
        setDetailState('error')
      })
    return () => controller.abort()
  }, [selectedId])

  const chartData = useMemo(() => {
    if (!detail?.equity?.length) return []
    const byDay = new Map<string, Record<string, string | number>>()
    for (const item of detail.equity) {
      if (!item?.date || !item.mode) continue
      const value = toFiniteNumber(item.equity_usdt)
      if (value == null) continue
      const day = String(item.date).slice(0, 10)
      const current = byDay.get(day) ?? { date: day }
      current[item.mode] = value
      byDay.set(day, current)
    }
    return Array.from(byDay.values()).sort((a, b) => String(a.date).localeCompare(String(b.date)))
  }, [detail])

  const modes = detail?.summary?.map((row) => row.mode) ?? []
  const selectedListing = listings.find((row) => row.run_id === selectedId) ?? null
  const featured = detail ? bestSummary(detail.summary) : null
  const featuredReturn = toFiniteNumber(featured?.total_return)
  const openCount = listings.length
  const registeredCount = listings.filter((row) => row.registered).length

  async function runVerify() {
    if (!selectedId) return
    setVerifyBusy(true)
    setVerifyError('')
    setVerify(null)
    try {
      const result = await postJson<VerifyResult>(
        `/marketplace/listings/${encodeURIComponent(selectedId)}/verify`,
        {},
      )
      setVerify(result)
    } catch (error: unknown) {
      setVerifyError(error instanceof Error ? error.message : String(error))
    } finally {
      setVerifyBusy(false)
    }
  }

  return (
    <div className={styles.root}>
      <header className={styles.hero}>
        <div className={styles.heroInner}>
          <div>
            <p className={styles.kicker}><Store size={14} /> Open market floor</p>
            <h1>Strategy Marketplace</h1>
            <p className={styles.heroLead}>
              Browse published stalls by public performance. Parameters and fills stay private;
              you only verify what seekers are allowed to see.
            </p>
          </div>
          <div className={styles.heroStats}>
            <div className={styles.statChip}>
              <span>Open stalls</span>
              <strong>{listState === 'ready' ? openCount : '—'}</strong>
            </div>
            <div className={styles.statChip}>
              <span>On-chain</span>
              <strong>{listState === 'ready' ? registeredCount : '—'}</strong>
            </div>
          </div>
        </div>
      </header>

      <section className={styles.floor}>
        <div className={styles.floorHead}>
          <div>
            <h2>Market stalls</h2>
            <p>Pick a listing to inspect its public curve and integrity proof.</p>
          </div>
          <button className="ds-btn ds-btn--secondary" type="button" onClick={() => void loadListings()}>
            <RefreshCw size={16} /> Refresh floor
          </button>
        </div>

        {listState === 'loading' ? (
          <div className="ds-banner" role="status">Opening the market floor…</div>
        ) : listState === 'error' ? (
          <div className="ds-banner ds-banner--danger" role="alert">
            <AlertCircle size={16} /> {listError}
          </div>
        ) : listings.length === 0 ? (
          <div className={styles.empty}>No stalls yet. Publish a backtest with DATABASE_URL set.</div>
        ) : (
          <div className={styles.stallGrid}>
            {listings.map((row) => {
              const best = bestSummary(row.summary)
              const bestReturn = toFiniteNumber(best?.total_return)
              const bestSharpe = toFiniteNumber(best?.annualized_sharpe)
              const active = row.run_id === selectedId
              return (
                <button
                  key={row.run_id}
                  type="button"
                  className={`${styles.stall} ${active ? styles.stallActive : ''}`}
                  onClick={() => setSelectedId(row.run_id)}
                  aria-pressed={active}
                >
                  <div className={styles.stallTop}>
                    <span
                      className={styles.stallMark}
                      style={{ background: STRATEGY_COLORS[String(best?.mode ?? '')] ?? 'var(--accent)' }}
                    />
                    <div className={styles.stallBadges}>
                      {row.registered ? (
                        <span className={`${styles.pill} ${styles.pillOn}`}><ShieldCheck size={12} /> On-chain</span>
                      ) : (
                        <span className={styles.pill}>Public only</span>
                      )}
                      {(row.has_commitment || row.strategy_commitment) ? (
                        <span className={styles.pill}>Committed</span>
                      ) : null}
                    </div>
                  </div>
                  <h3 className={styles.stallTitle}>{stallTitle(row)}</h3>
                  <p className={styles.stallId}>{row.run_id}</p>
                  <div className={styles.stallMetrics}>
                    <div>
                      <span className={styles.metricLabel}>Best return</span>
                      <strong
                        className={`${styles.metricValue} ${
                          bestReturn == null ? '' : bestReturn >= 0 ? styles.metricValuePositive : styles.metricValueNegative
                        }`}
                      >
                        {bestReturn == null ? '—' : formatPercent(bestReturn)}
                      </strong>
                    </div>
                    <div>
                      <span className={styles.metricLabel}>Sharpe</span>
                      <strong className={styles.metricValue}>
                        {bestSharpe == null ? '—' : formatSharpe(bestSharpe)}
                      </strong>
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {selectedId ? (
        <section className={styles.booth}>
          <div className={styles.boothHead}>
            <div>
              <p className={styles.sectionLabel}>Selected stall</p>
              <h2>{selectedListing ? stallTitle(selectedListing) : selectedId}</h2>
              <p className={styles.boothMeta}>
                <code>{selectedId}</code>
                {selectedListing?.source ? ` · ${selectedListing.source}` : ''}
                {detail?.note ? ` · ${detail.note}` : ''}
              </p>
            </div>
            <button
              className="ds-btn ds-btn--primary"
              type="button"
              disabled={verifyBusy || detailState !== 'ready'}
              onClick={() => void runVerify()}
            >
              <ShieldCheck size={16} /> {verifyBusy ? 'Verifying…' : 'Verify public hash'}
            </button>
          </div>

          {detailState === 'loading' ? (
            <div className="ds-banner" role="status">Loading stall performance…</div>
          ) : detailState === 'error' ? (
            <div className="ds-banner ds-banner--danger" role="alert">
              <AlertCircle size={16} /> {detailError}
            </div>
          ) : detail ? (
            <>
              <div className={styles.kpiStrip}>
                <div className={styles.kpi}>
                  <span>Headline return</span>
                  <strong
                    className={
                      featuredReturn == null ? undefined
                        : featuredReturn >= 0 ? styles.metricValuePositive : styles.metricValueNegative
                    }
                  >
                    {featuredReturn == null ? '—' : formatPercent(featuredReturn)}
                  </strong>
                </div>
                <div className={styles.kpi}>
                  <span>Sharpe</span>
                  <strong>{formatSharpe(featured?.annualized_sharpe)}</strong>
                </div>
                <div className={styles.kpi}>
                  <span>Max drawdown</span>
                  <strong>{formatPercent(featured?.max_drawdown)}</strong>
                </div>
                <div className={styles.kpi}>
                  <span>Final equity</span>
                  <strong>{formatUSDT(featured?.ending_equity_usdt)}</strong>
                </div>
              </div>

              <div className={styles.boothBody}>
                <div>
                  <p className={styles.sectionLabel}>Public scoreboard</p>
                  <div className="ds-table-scroll">
                    <table className={styles.modeTable}>
                      <thead>
                        <tr>
                          <th>Strategy</th>
                          <th className={styles.isNumber}>Return</th>
                          <th className={styles.isNumber}>Sharpe</th>
                          <th className={styles.isNumber}>Max DD</th>
                          <th className={styles.isNumber}>Final equity</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.summary.map((row) => (
                          <tr key={row.mode}>
                            <td>{labelFor(row.mode)}</td>
                            <td className={styles.isNumber}>{formatPercent(row.total_return)}</td>
                            <td className={styles.isNumber}>{formatSharpe(row.annualized_sharpe)}</td>
                            <td className={styles.isNumber}>{formatPercent(row.max_drawdown)}</td>
                            <td className={styles.isNumber}>{formatUSDT(row.ending_equity_usdt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div>
                  <p className={styles.sectionLabel}>Equity tape</p>
                  <div className={styles.chartWrap}>
                    {chartData.length ? (
                      <ResponsiveContainer width="100%" height={300}>
                        <LineChart data={chartData} margin={{ top: 12, right: 12, left: 0, bottom: 6 }}>
                          <CartesianGrid stroke="#E6EAEF" vertical={false} />
                          <XAxis dataKey="date" tick={{ fontSize: 11 }} tickFormatter={(value: string) => value.slice(5)} />
                          <YAxis tick={{ fontSize: 11 }} width={52} />
                          <Tooltip formatter={(value) => `${formatUSDT(value)} USDT`} />
                          <Legend />
                          {modes.map((mode) => (
                            <Line
                              key={mode}
                              type="linear"
                              dataKey={mode}
                              name={labelFor(mode)}
                              stroke={STRATEGY_COLORS[mode] ?? '#5B6776'}
                              dot={false}
                              strokeWidth={1.75}
                              isAnimationActive={false}
                            />
                          ))}
                        </LineChart>
                      </ResponsiveContainer>
                    ) : (
                      <div className={styles.empty}>No public equity series for this stall.</div>
                    )}
                  </div>
                </div>

                {verifyError ? (
                  <div className={`${styles.stateBanner} ${styles.stateDanger}`} role="alert">
                    <AlertCircle size={16} /> {verifyError}
                  </div>
                ) : null}
                {verify ? (
                  (() => {
                    const ok = verify.local_status === 'PUBLIC_MATCH'
                    return (
                      <div
                        className={`${styles.stateBanner} ${ok ? styles.stateSuccess : styles.stateDanger}`}
                        role={ok ? 'status' : 'alert'}
                      >
                        {ok ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
                        <div>
                          <strong>{verify.local_status}</strong>
                          <p className="is-mono">H(public)={verify.computed_public_hash}</p>
                          {verify.stored_result_hash ? (
                            <p className="is-mono">stored={verify.stored_result_hash}</p>
                          ) : null}
                          {verify.strategy_commitment ? (
                            <p className="is-mono">commitment={verify.strategy_commitment}</p>
                          ) : null}
                          {verify.chain?.status ? <p>Chain: {verify.chain.status}</p> : <p>Chain: not checked / unavailable</p>}
                          {verify.note ? <p>{verify.note}</p> : null}
                        </div>
                      </div>
                    )
                  })()
                ) : null}
              </div>
            </>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
