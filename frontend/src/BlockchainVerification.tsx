import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle, ArrowRight, CheckCircle2, ChevronDown, Clock3, Database, FileCheck2,
  Fingerprint, Link2, RefreshCw, ShieldCheck, ShieldX, SquarePen,
} from 'lucide-react'
import type { RunRecord } from './api'
import { getJson } from './api'
import styles from './BlockchainVerification.module.css'

type LoadStatus = 'loading' | 'ready' | 'error'
type Operation = 'prepare' | 'local' | 'verify'
type VerificationPayload = Record<string, unknown>
type RunDetails = RunRecord & {
  report_path?: string | null
  report_hash?: string | null
  transaction_hash?: string | null
  error_message?: string | null
}
type Props = {
  runs: RunRecord[]
  runsStatus: LoadStatus
  runsError: string
  refreshRuns: () => void
  onOpenHistory: () => void
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const data: unknown = await response.json()
    if (isObject(data) && 'detail' in data) {
      return typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)
    }
  } catch { /* Non-JSON error responses are possible. */ }
  return `HTTP ${response.status} ${response.statusText}`
}

function displayValue(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—'
  return String(value)
}

function maskSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSensitive)
  if (!isObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    /(?:api.?key|private.?key|secret|password|credential|authorization|token)/i.test(key)
      ? '[REDACTED]'
      : maskSensitive(item),
  ]))
}

function normalizedStatus(data: VerificationPayload | null): string | null {
  if (!data) return null
  const value = data.status ?? data.verification_status
  return typeof value === 'string' ? value.toUpperCase() : null
}

function hashValue(data: VerificationPayload | null, keys: string[]): string | null {
  if (!data) return null
  for (const key of keys) {
    const val = data[key]
    if (typeof val === 'string' && val.trim()) return val
  }
  return null
}

function statusLabel(status: string | undefined | null): string {
  if (!status) return '—'
  return status.charAt(0).toUpperCase() + status.slice(1)
}

function classifyResult(operation: Operation, result: VerificationPayload): {
  label: string
  tone: 'success' | 'warning' | 'error' | 'neutral'
  explanation: string
} {
  const status = normalizedStatus(result)
  if (operation === 'prepare') {
    return {
      label: 'Report prepared',
      tone: 'neutral',
      explanation: 'The local report preparation API responded. This does not register a blockchain transaction or prove chain integrity.',
    }
  }
  if (operation === 'local') {
    if (status === 'LOCAL_MATCH') return {
      label: 'LOCAL_MATCH',
      tone: 'success',
      explanation: 'Local report integrity matched. This is NOT blockchain verification.',
    }
    if (status === 'LOCAL_MISMATCH' || status === 'MISMATCH' || status === 'TAMPERED') return {
      label: status, tone: 'error',
      explanation: 'Local report integrity did not match. Check the saved report before proceeding.',
    }
    return {
      label: status ?? 'Local response received', tone: 'neutral',
      explanation: 'The local check returned data. Inspect the API response; no chain verification has been established.',
    }
  }

  const computed = hashValue(result, ['computed_hash', 'computedHash'])
  const onChain = hashValue(result, ['on_chain_hash', 'onChainHash'])
  if (computed && onChain && computed.toLowerCase() !== onChain.toLowerCase()) {
    return {
      label: 'HASH MISMATCH', tone: 'error',
      explanation: 'The API response contains different computed and on-chain hashes. Treat the record as not verified.',
    }
  }
  if (status === 'VERIFIED') return {
    label: 'VERIFIED', tone: 'success',
    explanation: 'B verification API reports that the saved report matches the hash read from the configured smart contract. This is a local/test-network integrity check, not a profitability guarantee.',
  }
  if (status === 'LOCAL_MATCH') return {
    label: 'LOCAL_MATCH', tone: 'warning',
    explanation: 'The API reports a local match only. There is no confirmed on-chain verification in this response.',
  }
  if (status === 'NOT_FOUND' || status === 'NOT_REGISTERED') return {
    label: status, tone: 'warning',
    explanation: 'The selected experiment does not have a matching on-chain record in the configured network/service.',
  }
  if (status === 'MISMATCH' || status === 'INVALID' || status === 'FAILED') return {
    label: status, tone: 'error',
    explanation: 'Verification was not successful. Review the on-chain and local hashes.',
  }
  return {
    label: status ?? 'Response received', tone: 'neutral',
    explanation: 'The verification service returned an unrecognized status. Inspect its JSON before interpreting the result.',
  }
}

function resultBadgeClass(tone: 'success' | 'warning' | 'error' | 'neutral'): string {
  switch (tone) {
    case 'success': return 'ds-badge ds-badge--positive'
    case 'warning': return 'ds-badge ds-badge--warning'
    case 'error': return 'ds-badge ds-badge--negative'
    default: return 'ds-badge'
  }
}

export default function BlockchainVerification({
  runs, runsStatus, runsError, refreshRuns, onOpenHistory,
}: Props) {
  const completedRuns = useMemo(
    () => runs.filter((run) => run.status === 'completed'),
    [runs],
  )
  const [selectedId, setSelectedId] = useState('')
  const [selectedDetail, setSelectedDetail] = useState<RunDetails | null>(null)
  const [detailError, setDetailError] = useState('')
  const [resultByOperation, setResultByOperation] = useState<
    Partial<Record<Operation, VerificationPayload>>
  >({})
  const [activeOperation, setActiveOperation] = useState<Operation | null>(null)
  const [operationError, setOperationError] = useState('')
  const [prepareConfirmed, setPrepareConfirmed] = useState(false)
  const inFlight = useRef(false)
  const selectionEpoch = useRef(0)

  // Choose an already-registered completed experiment when possible.
  useEffect(() => {
    if (!completedRuns.length) {
      if (selectedId) setSelectedId('')
      return
    }
    if (!completedRuns.some((run) => run.run_id === selectedId)) {
      const candidate = completedRuns.find((run) => run.registered === true) ?? completedRuns[0]
      setSelectedId(candidate.run_id)
    }
  }, [completedRuns, selectedId])

  useEffect(() => {
    selectionEpoch.current += 1
    const controller = new AbortController()
    setResultByOperation({})
    setSelectedDetail(null)
    setOperationError('')
    setDetailError('')
    setPrepareConfirmed(false)
    if (!selectedId) return () => controller.abort()
    getJson<RunDetails>(`/runs/${encodeURIComponent(selectedId)}`, controller.signal)
      .then((run) => setSelectedDetail(run))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setDetailError(errorMessage(error))
      })
    return () => controller.abort()
  }, [selectedId])

  const runFromList = completedRuns.find((run) => run.run_id === selectedId) ?? null
  const activeRun = selectedDetail?.run_id === selectedId ? selectedDetail : runFromList
  const isRegistered = activeRun?.registered === true
  const reportHash = activeRun?.report_hash ?? null
  const latestResult = activeOperation
    ? null
    : resultByOperation.verify ?? resultByOperation.local ?? resultByOperation.prepare ?? null
  const verifiedResult = resultByOperation.verify ?? null
  const computedHash = hashValue(verifiedResult, ['computed_hash', 'computedHash'])
  const onChainHash = hashValue(verifiedResult, ['on_chain_hash', 'onChainHash'])
  const requestDisabled = Boolean(activeOperation) || !selectedId || runsStatus !== 'ready'

  async function runAction(action: Operation) {
    if (!selectedId || requestDisabled || inFlight.current) return
    if (action === 'prepare' && (!prepareConfirmed || isRegistered)) return

    const epoch = selectionEpoch.current
    const runId = selectedId
    inFlight.current = true
    setActiveOperation(action)
    setOperationError('')
    const controller = new AbortController()
    const endpoint = `/api/runs/${encodeURIComponent(runId)}/blockchain`
    const path = action === 'prepare' ? 'prepare' : action === 'local' ? 'local-check' : 'verify'
    const method = action === 'local' ? 'GET' : 'POST'
    // verify can call B's service, so allow longer than a local GET.
    const timeout = setTimeout(() => controller.abort(), action === 'verify' ? 40000 : 20000)

    try {
      const response = await fetch(`${endpoint}/${path}`, { method, signal: controller.signal })
      if (!response.ok) throw new Error(await errorDetail(response))
      const json: unknown = await response.json()
      if (!isObject(json)) throw new Error('The API returned an unexpected non-object JSON response.')
      if (selectionEpoch.current !== epoch) return
      setResultByOperation((current) => ({ ...current, [action]: json }))
      if (action === 'prepare') {
        // Refetch report metadata after a local write. The UI never auto-registers.
        setPrepareConfirmed(false)
        refreshRuns()
        try {
          const refreshed = await getJson<RunDetails>(`/runs/${encodeURIComponent(runId)}`)
          if (selectionEpoch.current === epoch) setSelectedDetail(refreshed)
        } catch (error: unknown) {
          if (selectionEpoch.current === epoch) {
            setDetailError(`Report prepared, but could not refresh metadata: ${errorMessage(error)}`)
          }
        }
      }
    } catch (error: unknown) {
      if (selectionEpoch.current === epoch) {
        setOperationError(`${action === 'prepare' ? 'Prepare report' : action === 'local' ? 'Local integrity check' : 'On-chain verification'} failed: ${errorMessage(error)}. No automatic retry was attempted.`)
      }
    } finally {
      clearTimeout(timeout)
      inFlight.current = false
      if (selectionEpoch.current === epoch) setActiveOperation(null)
    }
  }

  return (
    <div className={styles.root}>
      <header className="ds-page-header">
        <div>
          <h1>Blockchain verification</h1>
          <p>Trace experiment reports from local SHA-256 fingerprints to on-chain integrity checks.</p>
        </div>
        <span className="ds-badge"><Link2 size={16} /> B API, configured test chain</span>
      </header>

      <div className="ds-banner">
        Verification proves report consistency, not strategy accuracy or profitability.
        Registration and LOCAL_MATCH are not the same as an on-chain VERIFIED result.
      </div>

      {runsStatus === 'error' && (
        <div role="alert" className="ds-banner ds-banner--danger">
          <AlertCircle size={16} />
          <div>
            <strong>Cannot retrieve experiment history.</strong>
            <p>{runsError}</p>
            <button type="button" onClick={refreshRuns} className="ds-btn ds-btn--ghost">Retry listing experiments</button>
          </div>
        </div>
      )}
      {runsStatus === 'loading' ? (
        <div className="ds-banner" role="status">Loading saved experiments…</div>
      ) : runsStatus === 'error' ? (
        <div className="ds-banner">Recheck the FastAPI connection before using verification tools.</div>
      ) : completedRuns.length === 0 ? (
        <div className="ds-banner">No completed experiment is available. Finish a backtest before verifying its report.</div>
      ) : (
        <>
          <section className="ds-panel">
            <div className="ds-panel__header">
              <div>
                <h2>Select a completed experiment</h2>
              </div>
              <button type="button" className="ds-btn ds-btn--secondary" onClick={onOpenHistory}>
                <Database size={16} /> Experiment History <ArrowRight size={14} />
              </button>
            </div>
            <div className={styles.selectionContent}>
              <label className="ds-field">
                <span>Experiment run ID</span>
                <span className="ds-control">
                  <Database size={16} aria-hidden="true" />
                  <select value={selectedId} disabled={Boolean(activeOperation)} onChange={(event) => setSelectedId(event.target.value)}>
                    {completedRuns.map((run) => (
                      <option key={run.run_id} value={run.run_id}>
                        {run.run_id} · {run.registered ? 'Registered' : 'Not registered'}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={16} aria-hidden="true" />
                </span>
              </label>
              {detailError && <div className={`ds-banner ds-banner--danger ${styles.inlineBanner}`} role="alert">{detailError}</div>}
              <div className={styles.metadataGrid}>
                <div>
                  <span>Run status</span>
                  <strong>{statusLabel(activeRun?.status)}</strong>
                </div>
                <div>
                  <span>Registration record</span>
                  <strong className={isRegistered ? styles.greenText : ''}>
                    {activeRun?.registered === true ? 'Recorded' : activeRun?.registered === false ? 'Not registered' : 'Unknown'}
                  </strong>
                </div>
                <div className={styles.hashField}>
                  <span>Stored report hash</span>
                  <code>{displayValue(reportHash)}</code>
                </div>
              </div>
              <p className={styles.metadataNote}>
                A “Recorded” registration flag comes from experiment metadata. It is not independently re-verified until you request verification below.
              </p>
            </div>
          </section>

          <div className={styles.workflowHeader}>
            <h2>Report verification steps</h2>
            <p>Each step requires a separate click. Changing experiments clears all previously displayed verification results.</p>
          </div>

          <div className={styles.workflowGrid}>
            <section className={`ds-panel ${styles.actionCard}`}>
              <div className={styles.iconSquare}><SquarePen size={16} /></div>
              <p className={styles.stepLabel}>Step 01 · Local write</p>
              <h3>Prepare report hash</h3>
              <p>Generate the canonical local report and fingerprint. This may update the report file and SQLite metadata, but creates no blockchain transaction.</p>
              {isRegistered ? (
                <div className={styles.softNotice}>
                  <ShieldCheck size={16} />
                  Preparation disabled for an already registered report to avoid modifying its stored evidence.
                </div>
              ) : (
                <label className={styles.confirmBox}>
                  <input
                    type="checkbox"
                    checked={prepareConfirmed}
                    onChange={(e) => setPrepareConfirmed(e.target.checked)}
                    disabled={requestDisabled}
                  />
                  <span>I understand this prepares or updates local report evidence.</span>
                </label>
              )}
              <button
                className="ds-btn ds-btn--secondary"
                type="button"
                disabled={requestDisabled || isRegistered || !prepareConfirmed}
                onClick={() => void runAction('prepare')}
              >
                {activeOperation === 'prepare' ? <RefreshCw size={16} /> : <Fingerprint size={16} />}
                {activeOperation === 'prepare' ? 'Preparing…' : 'Prepare local report'}
              </button>
            </section>

            <section className={`ds-panel ${styles.actionCard}`}>
              <div className={styles.iconSquare}><FileCheck2 size={16} /></div>
              <p className={styles.stepLabel}>Step 02 · Local read</p>
              <h3>Check local integrity</h3>
              <p>Recompute and compare the local report fingerprint using the C backend. This check does not read a smart contract.</p>
              <div className={styles.cardFoot}>GET /blockchain/local-check</div>
              <button
                className="ds-btn ds-btn--secondary"
                type="button"
                disabled={requestDisabled}
                onClick={() => void runAction('local')}
              >
                {activeOperation === 'local' ? <RefreshCw size={16} /> : <FileCheck2 size={16} />}
                {activeOperation === 'local' ? 'Checking…' : 'Check local integrity'}
              </button>
            </section>

            <section className={`ds-panel ${styles.actionCard}`}>
              <div className={styles.iconSquare}><ShieldCheck size={16} /></div>
              <p className={styles.stepLabel}>Step 03 · On-chain read</p>
              <h3>Verify via B API</h3>
              <p>Ask the configured verification service to compare the current report with the hash stored in the smart contract. No registration transaction is submitted.</p>
              <div className={styles.cardFoot}>POST /blockchain/verify</div>
              <button
                className="ds-btn ds-btn--primary"
                type="button"
                disabled={requestDisabled}
                onClick={() => void runAction('verify')}
              >
                {activeOperation === 'verify' ? <RefreshCw size={16} /> : <ShieldCheck size={16} />}
                {activeOperation === 'verify' ? 'Verifying…' : 'Verify on chain'}
              </button>
            </section>
          </div>

          {operationError && (
            <div className="ds-banner ds-banner--danger" role="alert">
              <AlertCircle size={16} />
              <span>{operationError}</span>
            </div>
          )}

          <section className="ds-panel">
            <div className="ds-panel__header">
              <div>
                <h2>Result inspection</h2>
              </div>
              <span className="ds-badge"><Clock3 size={16} /> Current session only</span>
            </div>
            {!latestResult && !activeOperation ? (
              <div className={styles.emptyState}>
                <ShieldX size={16} />
                <h3>Not verified in this session</h3>
                <p>Select a step above to query its backend API. A saved registration flag alone never produces a green VERIFIED result.</p>
              </div>
            ) : (
              <div className={styles.resultBody}>
                {activeOperation && (
                  <p className={styles.loadingSmall}>
                    <RefreshCw size={16} /> Request in progress: {activeOperation}…
                  </p>
                )}
                {(['prepare', 'local', 'verify'] as const).map((operation) => {
                  const result = resultByOperation[operation]
                  if (!result) return null
                  const classified = classifyResult(operation, result)
                  return (
                    <div className={styles.resultGroup} key={operation}>
                      <div className={styles.resultHeadline}>
                        <div>
                          <p className={styles.stepLabel}>
                            {operation === 'prepare' ? 'Local report' : operation === 'local' ? 'Local integrity' : 'On-chain verification'}
                          </p>
                          <h3>{classified.label}</h3>
                        </div>
                        <span className={resultBadgeClass(classified.tone)}>
                          {classified.tone === 'success' ? <CheckCircle2 size={16} /> : classified.tone === 'error' ? <AlertCircle size={16} /> : <Clock3 size={16} />}
                          {classified.tone === 'success' ? 'Passed' : classified.tone === 'error' ? 'Attention' : 'Review'}
                        </span>
                      </div>
                      <p className={styles.resultExplanation}>{classified.explanation}</p>
                      {operation === 'verify' && (computedHash || onChainHash) && (
                        <div className={styles.hashComparison}>
                          <div>
                            <span>Computed hash</span>
                            <code>{displayValue(computedHash)}</code>
                          </div>
                          <div>
                            <span>On-chain hash</span>
                            <code>{displayValue(onChainHash)}</code>
                          </div>
                        </div>
                      )}
                      <details className={styles.rawJson}>
                        <summary>Inspect API response (JSON)</summary>
                        <pre>{JSON.stringify(maskSensitive(result), null, 2)}</pre>
                      </details>
                    </div>
                  )
                })}
              </div>
            )}
            <div className="ds-panel__footer">
              Hardhat localhost (chain ID 31337) was used in earlier tests; this page queries whichever verification service and network B currently configures.
              It does not prove a public-chain transaction. Registration is excluded from this React phase.
            </div>
          </section>
        </>
      )}
    </div>
  )
}
