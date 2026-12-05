import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  AlertTriangle, ArrowRight, BarChart3, CheckCircle2, ChevronDown, ChevronRight,
  Clock3, FileClock, LockKeyhole, Play, RefreshCw,
} from 'lucide-react'
import { getJson, labelFor, ROLLING_VOL_MODE, RSI14_MODE } from './api'
import type { RunRecord } from './api'
import styles from './RunBacktest.module.css'

// This module creates an experiment only after an explicit review and confirmation.
// It never posts on mount, refresh, navigation, timeout, or a retry.
type LoadStatus = 'loading' | 'ready' | 'error'
type RunMode = 'all' | 'ma' | 'momentum' | 'mixed' | 'buy_hold' | typeof ROLLING_VOL_MODE | typeof RSI14_MODE
type FormKey = keyof Draft
type Draft = {
  mode: RunMode
  start_date: string
  end_date: string
  initial_cash: string
  commission_rate: string
  slippage_rate: string
  ma_short: string
  ma_long: string
  momentum_days: string
  rolling_volatility_return_days: string
  rolling_volatility_median_days: string
}
type BacktestPayload = {
  mode: RunMode
  start_date: string
  end_date: string
  initial_cash: number
  commission_rate: number
  slippage_rate: number
  ma_short: number
  ma_long: number
  momentum_days: number
  rolling_volatility_return_days: number
  rolling_volatility_median_days: number
}
type RunStatusRecord = RunRecord & { error_message?: string | null }
type SubmissionGuard = {
  state: 'pending' | 'accepted'
  run_id?: string
  when: string
}

type Props = {
  runs: RunRecord[]
  runsStatus: LoadStatus
  runsError: string
  refreshRuns: () => void
  onOpenHistory: () => void
  onSubmitted: (runId: string) => void
}

const MODE_OPTIONS: Array<{ value: RunMode; label: string; hint: string }> = [
  { value: 'all', label: 'All five strategies', hint: 'Recommended for the first demonstration' },
  { value: 'ma', label: 'MA Crossover', hint: 'Moving-average crossover' },
  { value: 'momentum', label: '20-day Momentum', hint: 'Momentum strategy' },
  { value: 'mixed', label: 'Equal-weight MA + Momentum', hint: 'Combined strategy' },
  { value: 'buy_hold', label: 'Buy & Hold', hint: 'Baseline strategy' },
  { value: ROLLING_VOL_MODE, label: labelFor(ROLLING_VOL_MODE), hint: 'Adaptive 60-day volatility vs. 90-day median regime switch (requires 151 warmup days)' },
  { value: RSI14_MODE, label: labelFor(RSI14_MODE), hint: 'Adapted from QuantConnect LEAN RsiAlphaModel. Uses a fixed 14-day RSI with 30/70 thresholds and 35/65 reset levels.' },
]
const VALID_MODES = MODE_OPTIONS.map((item) => item.value)
const STORAGE_KEY = '5017_backtest_submission_guard_v1'
const SUBMIT_TIMEOUT_MS = 15000

function loadGuard(): SubmissionGuard | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && 'state' in value &&
        ((value as { state: unknown }).state === 'pending' ||
         (value as { state: unknown }).state === 'accepted')) {
      return value as SubmissionGuard
    }
  } catch {
    // Browser privacy settings may disable sessionStorage.
  }
  return null
}

function saveGuard(guard: SubmissionGuard | null) {
  try {
    if (guard) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(guard))
    else sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // The in-memory guard still blocks repeat submissions in this tab.
  }
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function numberFrom(value: string): number {
  if (!value.trim()) return NaN
  return Number(value)
}

function validateDraft(draft: Draft): string[] {
  const errors: string[] = []
  if (!VALID_MODES.includes(draft.mode)) errors.push('Choose a valid strategy.')
  if (!isIsoDate(draft.start_date) || !isIsoDate(draft.end_date)) {
    errors.push('Use valid start and end dates (UTC).')
  } else if (draft.start_date > draft.end_date) {
    errors.push('Start date must be before or equal to end date.')
  }
  const positiveInts: Array<keyof Draft> = ['ma_short', 'ma_long', 'momentum_days', 'rolling_volatility_median_days']
  for (const key of positiveInts) {
    const value = numberFrom(draft[key])
    if (!Number.isInteger(value) || value < 1) {
      errors.push(`${key.replaceAll('_', ' ')} must be a positive integer.`)
    }
  }
  const volDays = numberFrom(draft.rolling_volatility_return_days)
  if (!Number.isInteger(volDays) || volDays < 2) {
    errors.push('Rolling volatility window must be an integer of at least 2 days.')
  }
  const short = numberFrom(draft.ma_short)
  const long = numberFrom(draft.ma_long)
  if (Number.isFinite(short) && Number.isFinite(long) && short >= long) {
    errors.push('MA short period must be smaller than MA long period.')
  }
  if (!(numberFrom(draft.initial_cash) >= 1 && Number.isFinite(numberFrom(draft.initial_cash)))) {
    errors.push('Initial cash must be at least 1 USDT.')
  }
  for (const key of ['commission_rate', 'slippage_rate'] as const) {
    const value = numberFrom(draft[key])
    if (!(value >= 0 && value < 1 && Number.isFinite(value))) {
      errors.push(`${key.replaceAll('_', ' ')} must be a fraction between 0 and 1 (exclusive of 1).`)
    }
  }
  return errors
}

function makePayload(draft: Draft): BacktestPayload {
  return {
    mode: draft.mode,
    start_date: draft.start_date,
    end_date: draft.end_date,
    initial_cash: numberFrom(draft.initial_cash),
    commission_rate: numberFrom(draft.commission_rate),
    slippage_rate: numberFrom(draft.slippage_rate),
    ma_short: numberFrom(draft.ma_short),
    ma_long: numberFrom(draft.ma_long),
    momentum_days: numberFrom(draft.momentum_days),
    rolling_volatility_return_days: numberFrom(draft.rolling_volatility_return_days),
    rolling_volatility_median_days: numberFrom(draft.rolling_volatility_median_days),
  }
}

function parseDefaultConfig(config: unknown): Draft {
  if (!config || typeof config !== 'object') throw new Error('The /config response is not a JSON object.')
  const record = config as Record<string, unknown>
  const field = (key: string): string => {
    const value = record[key]
    if (value == null || value === '') throw new Error(`Missing default configuration field: ${key}`)
    return String(value)
  }
  const draft: Draft = {
    mode: 'all',
    start_date: field('start_date').slice(0, 10),
    end_date: field('end_date').slice(0, 10),
    initial_cash: field('initial_cash'),
    commission_rate: field('commission_rate'),
    slippage_rate: field('slippage_rate'),
    ma_short: field('ma_short'),
    ma_long: field('ma_long'),
    momentum_days: field('momentum_days'),
    rolling_volatility_return_days: field('rolling_volatility_return_days'),
    rolling_volatility_median_days: field('rolling_volatility_median_days'),
  }
  const errors = validateDraft(draft)
  if (errors.length) throw new Error(`Invalid backend defaults: ${errors.join(' ')}`)
  return draft
}

async function responseError(response: Response): Promise<string> {
  try {
    const data: unknown = await response.json()
    if (data && typeof data === 'object' && 'detail' in data) {
      const detail = (data as { detail: unknown }).detail
      return typeof detail === 'string' ? detail : JSON.stringify(detail)
    }
  } catch {
    // A non-JSON response is still an HTTP failure.
  }
  return `HTTP ${response.status} ${response.statusText}`
}

function statusLabel(status: string): string {
  if (!status) return '—'
  return status.charAt(0).toUpperCase() + status.slice(1)
}

function NumberField({ label, hint, value, step, min, max, disabled, onChange }: {
  label: string; hint: string; value: string; step: string; min: string; max?: string
  disabled: boolean; onChange: (value: string) => void
}) {
  return (
    <label className="ds-field">
      <span>{label}</span>
      <span className="ds-control">
        <input
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
      </span>
      <small className={styles.hint}>{hint}</small>
    </label>
  )
}

function Group({ step, title, description, children }: {
  step: string
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <section className="ds-panel">
      <div className="ds-panel__header">
        <div>
          <p className="ds-panel__eyebrow">Step {step}</p>
          <h2>{title}</h2>
          <p className={styles.groupDesc}>{description}</p>
        </div>
      </div>
      <div className={styles.groupBody}>{children}</div>
    </section>
  )
}

export default function RunBacktest({
  runs, runsStatus, runsError, refreshRuns, onOpenHistory, onSubmitted,
}: Props) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [configStatus, setConfigStatus] = useState<LoadStatus>('loading')
  const [configError, setConfigError] = useState('')
  const [review, setReview] = useState<BacktestPayload | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [guard, setGuard] = useState<SubmissionGuard | null>(() => loadGuard())
  const [phase, setPhase] = useState<'editing' | 'submitting' | 'accepted' | 'uncertain'>(
    () => {
      const saved = loadGuard()
      return saved?.state === 'accepted' ? 'accepted' : saved ? 'uncertain' : 'editing'
    },
  )
  const [submitMessage, setSubmitMessage] = useState('')
  const [statusRecord, setStatusRecord] = useState<RunStatusRecord | null>(null)
  const [statusLoading, setStatusLoading] = useState(false)
  const [unlockChecked, setUnlockChecked] = useState(false)
  const inFlight = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    setConfigStatus('loading')
    getJson<unknown>('/config', controller.signal)
      .then((raw) => {
        setDraft(parseDefaultConfig(raw))
        setConfigStatus('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setConfigError(error instanceof Error ? error.message : String(error))
        setConfigStatus('error')
      })
    return () => controller.abort()
  }, [])

  const activeRuns = useMemo(
    () => runs.filter((item) => item.status === 'running' || item.status === 'queued'),
    [runs],
  )
  const formErrors = draft ? validateDraft(draft) : ['Waiting for backend configuration.']
  const isBlocked = runsStatus !== 'ready' || configStatus !== 'ready' ||
    activeRuns.length > 0 || Boolean(guard) || phase === 'submitting'
  const formDisabled = configStatus !== 'ready' || Boolean(guard) || phase === 'submitting'

  function updateField(key: FormKey, value: string) {
    if (!draft || formDisabled) return
    setDraft({ ...draft, [key]: value })
    setReview(null)
    setConfirmed(false)
    setSubmitMessage('')
  }

  function beginReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft || isBlocked || formErrors.length) return
    setReview(makePayload(draft))
    setConfirmed(false)
    setSubmitMessage('')
    setPhase('editing')
  }

  async function submitOnce() {
    if (!review || !draft || !confirmed || isBlocked || formErrors.length || inFlight.current) return
    // Guard against a stale review if any field changed.
    if (JSON.stringify(review) !== JSON.stringify(makePayload(draft))) return

    inFlight.current = true
    const pending: SubmissionGuard = { state: 'pending', when: new Date().toISOString() }
    setGuard(pending)
    saveGuard(pending)
    setPhase('submitting')
    setSubmitMessage('')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), SUBMIT_TIMEOUT_MS)
    try {
      const response = await fetch('/api/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(review),
        signal: controller.signal,
      })
      if (!response.ok) {
        // Even an error response may follow a partially created record.
        // Without a server idempotency key, require history review before retry.
        const detail = await responseError(response)
        throw new Error(`HTTP ${response.status}: ${detail}`)
      }
      const data: unknown = await response.json()
      if (!data || typeof data !== 'object' ||
          !('run_id' in data) || typeof (data as { run_id: unknown }).run_id !== 'string' ||
          !(data as { run_id: string }).run_id.trim()) {
        throw new Error('The server responded without a usable run ID.')
      }
      const runId = (data as { run_id: string }).run_id
      const accepted: SubmissionGuard = {
        state: 'accepted',
        when: new Date().toISOString(),
        run_id: runId,
      }
      setGuard(accepted)
      saveGuard(accepted)
      setPhase('accepted')
      setSubmitMessage(`Run accepted: ${runId}. The calculation continues on the backend.`)
      setReview(null)
      setConfirmed(false)
      onSubmitted(runId)
    } catch (error: unknown) {
      // Backend may have processed POST even if the client lost the response.
      // Do not clear the session guard and do not retry automatically.
      setPhase('uncertain')
      setSubmitMessage(
        `Submission status is uncertain (${error instanceof Error ? error.message : String(error)}). ` +
        'The backend may already have created a run. Open Experiment History and inspect it before attempting anything else.'
      )
      refreshRuns()
    } finally {
      clearTimeout(timer)
      inFlight.current = false
    }
  }

  async function checkAcceptedStatus() {
    const runId = guard?.run_id
    if (!runId || statusLoading) return
    setStatusLoading(true)
    try {
      const record = await getJson<RunStatusRecord>(`/runs/${encodeURIComponent(runId)}`)
      setStatusRecord(record)
    } catch (error: unknown) {
      setSubmitMessage(
        `Could not refresh the accepted run: ${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      setStatusLoading(false)
    }
  }

  function unlockAfterReview() {
    if (!unlockChecked || inFlight.current || activeRuns.length || runsStatus !== 'ready') return
    setGuard(null)
    saveGuard(null)
    setPhase('editing')
    setConfirmed(false)
    setReview(null)
    setSubmitMessage('')
    setUnlockChecked(false)
    setStatusRecord(null)
    refreshRuns()
  }

  const modeLabel = MODE_OPTIONS.find((item) => item.value === draft?.mode)
  const readyToReview = !isBlocked && formErrors.length === 0

  return (
    <div className={styles.root}>
      <header className="ds-page-header">
        <div>
          <h1>Run backtest</h1>
          <p>Configure a historical experiment, review the parameters, then submit one job to the existing Backtrader service.</p>
        </div>
        <span className="ds-badge"><Clock3 size={16} /> Historical simulation</span>
      </header>

      <div className="ds-banner">
        Only the final confirmed action calls POST /runs. Backtest orders are simulated and never sent to Binance.
      </div>

      {runsStatus === 'error' && (
        <div className="ds-banner ds-banner--danger" role="alert">
          <AlertTriangle size={16} />
          <div>Cannot verify existing jobs: {runsError}. New submissions are disabled until the run list is available.</div>
        </div>
      )}
      {runsStatus === 'loading' && (
        <div className="ds-banner" role="status">Checking for other active experiments…</div>
      )}
      {activeRuns.length > 0 && (
        <div className={`${styles.stateBanner} ${styles.stateWarning}`} role="status">
          <Clock3 size={16} />
          <div>
            <strong>Another backtest is queued or running</strong>
            <p>Submission is disabled until it finishes. Active Run ID: <code>{activeRuns[0].run_id}</code></p>
            <button type="button" className="ds-btn ds-btn--ghost" onClick={refreshRuns}>Refresh experiment status</button>
          </div>
        </div>
      )}

      {configStatus === 'loading' ? (
        <div className="ds-banner" role="status">Loading verified defaults from GET /config…</div>
      ) : configStatus === 'error' || !draft ? (
        <div className="ds-banner ds-banner--danger" role="alert">
          <AlertTriangle size={16} />
          <div>
            <strong>Cannot load configuration.</strong>
            <p>{configError}</p>
            <p>Keep the existing Streamlit page for launching experiments until the backend is available.</p>
          </div>
        </div>
      ) : (
        <form onSubmit={beginReview} noValidate>
          <Group step="01" title="Strategy configuration" description="Choose one strategy or compare all five in a single experiment.">
            <label className="ds-field">
              <span>Strategy</span>
              <span className="ds-control">
                <BarChart3 size={16} aria-hidden="true" />
                <select
                  value={draft.mode}
                  disabled={formDisabled}
                  onChange={(event) => updateField('mode', event.target.value)}
                >
                  {MODE_OPTIONS.map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </select>
                <ChevronDown size={16} aria-hidden="true" />
              </span>
              <small className={styles.hint}>{modeLabel?.hint ?? 'Select a valid strategy'}</small>
            </label>
          </Group>

          <Group step="02" title="Backtest period" description="Use UTC calendar dates. A may require additional warm-up price history.">
            <div className={styles.formGrid}>
              <label className="ds-field">
                <span>Start date (UTC)</span>
                <span className="ds-control">
                  <input type="date" value={draft.start_date} disabled={formDisabled}
                    onChange={(event) => updateField('start_date', event.target.value)} />
                </span>
              </label>
              <label className="ds-field">
                <span>End date (UTC)</span>
                <span className="ds-control">
                  <input type="date" value={draft.end_date} disabled={formDisabled}
                    onChange={(event) => updateField('end_date', event.target.value)} />
                </span>
              </label>
            </div>
          </Group>

          <Group step="03" title="Capital and transaction costs" description="Fractional rates use decimal form (0.001 = 0.1%).">
            <div className={styles.formGrid}>
              <NumberField label="Initial cash (USDT)" hint="Virtual starting portfolio value" value={draft.initial_cash}
                min="1" step="100" disabled={formDisabled} onChange={(v) => updateField('initial_cash', v)} />
              <NumberField label="Commission rate" hint="Fraction (not percent)" value={draft.commission_rate}
                min="0" max="0.999999" step="0.0001" disabled={formDisabled} onChange={(v) => updateField('commission_rate', v)} />
              <NumberField label="Slippage rate" hint="Fraction (not percent)" value={draft.slippage_rate}
                min="0" max="0.999999" step="0.0001" disabled={formDisabled} onChange={(v) => updateField('slippage_rate', v)} />
            </div>
          </Group>

          <Group step="04" title="Strategy parameters" description="The current FastAPI schema requires these fields even when you select one strategy.">
            <div className={styles.formGrid}>
              <NumberField label="MA short period" hint="Must be smaller than MA long" value={draft.ma_short}
                min="1" step="1" disabled={formDisabled} onChange={(v) => updateField('ma_short', v)} />
              <NumberField label="MA long period" hint="Must be larger than MA short" value={draft.ma_long}
                min="1" step="1" disabled={formDisabled} onChange={(v) => updateField('ma_long', v)} />
              <NumberField label="Momentum period (days)" hint="Positive integer" value={draft.momentum_days}
                min="1" step="1" disabled={formDisabled} onChange={(v) => updateField('momentum_days', v)} />
              <NumberField label="Volatility window (days)" hint="Rolling return stdev window (default 60)" value={draft.rolling_volatility_return_days}
                min="2" step="1" disabled={formDisabled} onChange={(v) => updateField('rolling_volatility_return_days', v)} />
              <NumberField label="Median window (days)" hint="Trailing volatility median window (default 90)" value={draft.rolling_volatility_median_days}
                min="1" step="1" disabled={formDisabled} onChange={(v) => updateField('rolling_volatility_median_days', v)} />
            </div>
          </Group>

          <section className="ds-panel">
            <div className="ds-panel__header">
              <div>
                <p className="ds-panel__eyebrow">Controlled submission</p>
                <h2>Review and submit</h2>
                <p className={styles.groupDesc}>Nothing is submitted until you explicitly confirm below.</p>
              </div>
              <button type="submit" disabled={!readyToReview} className="ds-btn ds-btn--secondary">
                Review configuration <ChevronRight size={16} />
              </button>
            </div>

            {formErrors.length > 0 && (
              <div className={`ds-banner ds-banner--danger ${styles.inlineBanner}`} role="alert">
                <div>
                  <strong>Configuration needs attention</strong>
                  <ul className={styles.errorList}>{formErrors.map((error) => <li key={error}>{error}</li>)}</ul>
                </div>
              </div>
            )}

            {review && !guard && (
              <div className={styles.reviewContents}>
                <p className={styles.reviewEyebrow}>Configuration snapshot for manual confirmation</p>
                <dl className={styles.reviewGrid}>
                  <div><dt>Strategy</dt><dd>{MODE_OPTIONS.find((item) => item.value === review.mode)?.label}</dd></div>
                  <div><dt>UTC period</dt><dd>{review.start_date} — {review.end_date}</dd></div>
                  <div><dt>Initial capital</dt><dd>{review.initial_cash.toLocaleString('en-US')} USDT</dd></div>
                  <div><dt>Commission / Slippage</dt><dd>{review.commission_rate} / {review.slippage_rate}</dd></div>
                  <div><dt>MA short / MA long</dt><dd>{review.ma_short} / {review.ma_long}</dd></div>
                  <div><dt>Momentum / Vol / Median days</dt><dd>{review.momentum_days} / {review.rolling_volatility_return_days} / {review.rolling_volatility_median_days}</dd></div>
                </dl>
                <label className={styles.confirmLabel}>
                  <input type="checkbox" checked={confirmed} disabled={runsStatus !== 'ready' || !!activeRuns.length}
                    onChange={(event) => setConfirmed(event.target.checked)} />
                  <span>I reviewed these parameters and want to create exactly one historical backtest.</span>
                </label>
                <button
                  type="button"
                  className={`ds-btn ds-btn--primary ${styles.submitGap}`}
                  onClick={submitOnce}
                  disabled={!confirmed || isBlocked}
                >
                  <Play size={16} /> Submit ONE backtest
                </button>
              </div>
            )}

            {guard && (
              <div
                className={`${styles.stateBanner} ${guard.state === 'accepted' ? styles.stateSuccess : styles.stateWarning} ${styles.guardBanner}`}
                role="status"
              >
                {guard.state === 'accepted' ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                <div>
                  <strong>{guard.state === 'accepted' ? 'Experiment accepted. Submission locked' : 'Submission may have been processed. Retry locked'}</strong>
                  <p>{submitMessage || (guard.state === 'accepted'
                    ? `The server accepted Run ID: ${guard.run_id}. You can check its status below.`
                    : 'An earlier submission is unresolved. Check Experiment History before considering another submission.')}</p>
                  {guard.run_id && <code className={styles.runIdentifier}>{guard.run_id}</code>}
                  <div className={styles.actionRow}>
                    <button type="button" className="ds-btn ds-btn--secondary" onClick={onOpenHistory}>
                      <FileClock size={16} /> Open Experiment History <ArrowRight size={14} />
                    </button>
                    {guard.run_id && (
                      <button type="button" className="ds-btn ds-btn--secondary" disabled={statusLoading} onClick={checkAcceptedStatus}>
                        <RefreshCw size={16} /> {statusLoading ? 'Checking…' : 'Check run status'}
                      </button>
                    )}
                  </div>
                  {statusRecord && <p className={styles.statusLine}>
                    Latest status: <strong>{statusLabel(statusRecord.status)}</strong>
                    {statusRecord.status === 'failed' && statusRecord.error_message
                      ? ` · ${statusRecord.error_message}` : ''}
                  </p>}
                </div>
              </div>
            )}

            {guard && (
              <div className={styles.unlockBox}>
                <p>Need another experiment? First check Experiment History and confirm no unintended duplicate. A completed or failed job should be reviewed before unlocking the next manual attempt.</p>
                <label className={styles.confirmLabel}>
                  <input type="checkbox" checked={unlockChecked} onChange={(event) => setUnlockChecked(event.target.checked)} />
                  <span>I checked the experiment history and understand that a previous request may already exist.</span>
                </label>
                <button type="button" className={`ds-btn ds-btn--secondary ${styles.submitGap}`}
                  disabled={!unlockChecked || activeRuns.length > 0 || runsStatus !== 'ready' || phase === 'submitting'}
                  onClick={unlockAfterReview}>
                  Unlock a new manual attempt
                </button>
              </div>
            )}

            <div className="ds-panel__footer">
              <LockKeyhole size={14} aria-hidden="true" />
              FastAPI backend. Each accepted run gets its own directory. No automatic submission, retry, or trading.
            </div>
          </section>
        </form>
      )}
    </div>
  )
}
