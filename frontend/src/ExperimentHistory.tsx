import { useMemo, useState } from 'react'
import {
  ArrowRight, CheckCircle2, ChevronDown, Clock3, Database,
  Filter, Search, ShieldCheck, XCircle,
} from 'lucide-react'
import type { RunRecord } from './api'
import styles from './ExperimentHistory.module.css'

type Props = {
  runs: RunRecord[]
  onOpenDashboard: (runId: string) => void
}
type StatusFilter = 'all' | 'completed' | 'running' | 'queued' | 'failed'

function statusLabel(status: string): string {
  if (!status) return '—'
  return status.charAt(0).toUpperCase() + status.slice(1)
}

function statusToneClass(status: string): string {
  switch (status) {
    case 'completed': return styles.statusPositive
    case 'running': return styles.statusInfo
    case 'queued': return styles.statusWarning
    case 'failed': return styles.statusNegative
    default: return styles.statusNeutral
  }
}

function utcDateTime(value?: string | null): string {
  if (!value) return '—'
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return value
  return new Date(parsed).toLocaleString('en-GB', {
    timeZone: 'UTC', year: 'numeric', month: 'short',
    day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const sensitive = /(?:secret|password|private.?key|api.?key|token|credential)/i.test(key)
        return [key, sensitive ? '[REDACTED]' : redact(item)]
      }),
    )
  }
  return value
}

function DetailField({ label, value, monospace = false }: {
  label: string
  value: string
  monospace?: boolean
}) {
  return (
    <div className={styles.detailField}>
      <span>{label}</span>
      <strong className={monospace ? styles.monospace : ''}>{value}</strong>
    </div>
  )
}

export default function ExperimentHistory({ runs, onOpenDashboard }: Props) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [source, setSource] = useState('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const statusCounts = useMemo(() => {
    const completed = runs.filter((item) => item.status === 'completed').length
    const running = runs.filter((item) =>
      item.status === 'running' || item.status === 'queued').length
    const failed = runs.filter((item) => item.status === 'failed').length
    return { total: runs.length, completed, running, failed }
  }, [runs])

  const sources = useMemo(
    () => [...new Set(runs.map((item) => item.source).filter((s): s is string => Boolean(s)))].sort(),
    [runs],
  )

  const filtered = useMemo(() => {
    const text = query.trim().toLowerCase()
    return runs
      .filter((item) => {
        const matchesFilter = filter === 'all' || item.status === filter
        const matchesSource = source === 'all' || item.source === source
        const matchesText = !text || [
          item.run_id,
          item.source ?? '',
          item.status,
        ].some((field) => field.toLowerCase().includes(text))
        return matchesFilter && matchesSource && matchesText
      })
      .slice()
      .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
  }, [runs, filter, source, query])

  const selected = runs.find((item) => item.run_id === selectedId) ?? null
  const detailed = selected as (RunRecord & {
    error_message?: string | null
    result_dir?: string | null
    report_path?: string | null
    transaction_hash?: string | null
  }) | null

  const resetFilters = () => {
    setQuery('')
    setFilter('all')
    setSource('all')
  }

  return (
    <div className={styles.historyPage}>
      <header className="ds-page-header">
        <div>
          <h1>Experiment history</h1>
          <p>Explore saved backtest runs, review their status and trace their metadata.</p>
        </div>
        <span className="ds-badge"><ShieldCheck size={16} /> Saved records, read-only</span>
      </header>

      <div className="ds-banner">
        Metadata from the existing backend. Historical results are simulated, not live trading.
      </div>

      <div className={styles.statGrid}>
        <div className={styles.statCard}>
          <span>Total experiments</span>
          <strong>{statusCounts.total}</strong>
          <small>Records currently returned by FastAPI</small>
        </div>
        <div className={styles.statCard}>
          <span>Completed</span>
          <strong className={styles.statCompleted}>{statusCounts.completed}</strong>
          <small>Results available for research</small>
        </div>
        <div className={styles.statCard}>
          <span>Queued / running</span>
          <strong>{statusCounts.running}</strong>
          <small>In-progress experiment records</small>
        </div>
        <div className={styles.statCard}>
          <span>Failed</span>
          <strong className={statusCounts.failed ? styles.statFailed : ''}>{statusCounts.failed}</strong>
          <small>Inspect error details below</small>
        </div>
      </div>

      <section className="ds-panel">
        <div className="ds-panel__header">
          <div>
            <h2>Saved experiments</h2>
          </div>
          <span className="ds-panel__meta">{filtered.length} of {runs.length} shown</span>
        </div>

        <div className={styles.toolbar}>
          <label className={`ds-control ${styles.searchControl}`}>
            <Search size={16} aria-hidden="true" />
            <span className={styles.srOnly}>Search run ID, source or status</span>
            <input
              type="search"
              placeholder="Search run ID, source or status"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>

          <label className={`ds-control ${styles.filterControl}`}>
            <Filter size={16} aria-hidden="true" />
            <span className={styles.srOnly}>Filter by status</span>
            <select value={filter} onChange={(event) => setFilter(event.target.value as StatusFilter)}>
              <option value="all">All statuses</option>
              <option value="completed">Completed</option>
              <option value="running">Running</option>
              <option value="queued">Queued</option>
              <option value="failed">Failed</option>
            </select>
            <ChevronDown size={16} aria-hidden="true" />
          </label>

          <label className={`ds-control ${styles.filterControl}`}>
            <Database size={16} aria-hidden="true" />
            <span className={styles.srOnly}>Filter by source</span>
            <select value={source} onChange={(event) => setSource(event.target.value)}>
              <option value="all">All sources</option>
              {sources.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
            <ChevronDown size={16} aria-hidden="true" />
          </label>
        </div>

        {runs.length === 0 ? (
          <div className={styles.empty}>
            <Database size={16} aria-hidden="true" />
            <h3>No experiments found</h3>
            <p>Experiment records will appear here after they are created by the existing Streamlit application.</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className={styles.empty}>
            <Search size={16} aria-hidden="true" />
            <h3>No matching experiments</h3>
            <p>Try a different search or status filter.</p>
            <button className="ds-btn ds-btn--secondary" onClick={resetFilters} type="button">Clear filters</button>
          </div>
        ) : (
          <div className={`ds-table-scroll ${styles.tableScroll}`}>
            <table className={`ds-table ${styles.historyTable}`}>
              <thead>
                <tr>
                  <th>Run ID</th>
                  <th>Source</th>
                  <th>Status</th>
                  <th>Created (UTC)</th>
                  <th>Finished (UTC)</th>
                  <th>Chain registration</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => (
                  <tr key={item.run_id} className={selectedId === item.run_id ? 'is-selected' : ''}>
                    <td className={`is-mono ${styles.runId}`}>{item.run_id}</td>
                    <td>{item.source ?? '—'}</td>
                    <td><span className={statusToneClass(item.status)}>{statusLabel(item.status)}</span></td>
                    <td className={`is-mono ${styles.dateCell}`}>{utcDateTime(item.created_at)}</td>
                    <td className={`is-mono ${styles.dateCell}`}>{utcDateTime(item.finished_at)}</td>
                    <td>
                      {item.registered === true ? (
                        <span className={styles.chainYes}><CheckCircle2 size={14} /> Registered</span>
                      ) : item.registered === false ? (
                        <span className={styles.chainNo}>Not registered</span>
                      ) : (
                        <span className={styles.chainNo}>Unknown</span>
                      )}
                    </td>
                    <td>
                      <button
                        className="ds-btn ds-btn--ghost"
                        type="button"
                        aria-expanded={selectedId === item.run_id}
                        aria-label={`Inspect experiment ${item.run_id}`}
                        onClick={() => setSelectedId((previous) => previous === item.run_id ? null : item.run_id)}
                      >
                        {selectedId === item.run_id ? 'Hide' : 'Inspect'}
                        <ArrowRight size={14} aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {detailed && (
        <section className="ds-panel" aria-label={`Experiment details for ${detailed.run_id}`}>
          <div className="ds-panel__header">
            <div>
              <h2>Experiment details</h2>
            </div>
            <button type="button" className="ds-btn ds-btn--ghost" onClick={() => setSelectedId(null)}>Close details</button>
          </div>

          <div className={styles.detailGrid}>
            <DetailField label="Run ID" value={detailed.run_id} monospace />
            <DetailField label="Status" value={statusLabel(detailed.status)} />
            <DetailField label="Source" value={detailed.source ?? '—'} />
            <DetailField label="Created (UTC)" value={utcDateTime(detailed.created_at)} />
            <DetailField label="Finished (UTC)" value={utcDateTime(detailed.finished_at)} />
            <DetailField
              label="On-chain registration"
              value={detailed.registered === true ? 'Recorded' : detailed.registered === false ? 'Not recorded' : 'Unknown'}
            />
            <DetailField label="Result directory" value={detailed.result_dir ?? '—'} monospace />
            <DetailField label="Report hash" value={detailed.report_hash ?? '—'} monospace />
          </div>

          {detailed.error_message && (
            <div className="ds-banner ds-banner--danger" role="status">
              <XCircle size={16} aria-hidden="true" />
              <div><strong>Experiment error</strong><p>{detailed.error_message}</p></div>
            </div>
          )}

          <div className={styles.detailActions}>
            {detailed.status === 'completed' ? (
              <button
                type="button"
                className="ds-btn ds-btn--primary"
                onClick={() => onOpenDashboard(detailed.run_id)}
              >
                View in Strategy Dashboard <ArrowRight size={16} aria-hidden="true" />
              </button>
            ) : (
              <span className={styles.unavailable}><Clock3 size={16} /> Performance view is available for completed experiments only.</span>
            )}
          </div>

          <details className={styles.rawDetails}>
            <summary>Show complete record (JSON)</summary>
            <pre>{JSON.stringify(redact(detailed), null, 2)}</pre>
          </details>
          <div className="ds-panel__footer">
            Registration is not equivalent to on-chain verification. Use Blockchain Verification for that check.
          </div>
        </section>
      )}
    </div>
  )
}
