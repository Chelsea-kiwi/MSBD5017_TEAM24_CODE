# Blockchain-Anchored Multi-Strategy Portfolio Back-testing & Execution Framework

A full-stack cryptocurrency quantitative research, verifiable backtesting, **Strategy Marketplace**, on-chain attestation, and Binance Spot Testnet execution framework (MSBD5017 Team 24).

## Overview

Traditional quantitative strategy evaluation suffers from a fundamental trust gap:
- **Tamper risk**: Off-chain backtest reports can be silently edited after generation.
- **Privacy vs. transparency**: Strategy providers want to prove historical performance to seekers without exposing proprietary parameters or trade-level fills prior to licensing.
- **Lack of independent verification**: Buyers need a low-cost way to verify that published performance matches an immutable on-chain commitment.

This project addresses these challenges through a layered architecture:
- **Off-chain full reports, on-chain cryptographic fingerprints**: Complete datasets and backtest outputs remain off-chain; Ethereum smart contracts store only immutable SHA-256 commitments (`resultHash` for public performance and `strategyCommitment` for private configuration/fills).
- **Adaptive 60/90 Rolling Volatility Strategy (`rolling_volatility_60_90_v1`)**: Dynamically switches between trend-following (10/30 SMA crossover) and momentum (20-day momentum) based on each asset's 60-day rolling volatility relative to its trailing 90-day median volatility.
- **Unified Web Console & Safety-Gated Testnet Integration**: A React + FastAPI platform combining strategy analytics, asynchronous backtest execution, Marketplace browsing & verification, user authentication (Neon Postgres / SQLite), and strictly gated Binance Spot Testnet inspection and order workflows.

---

## Project Architecture

```text
MSBD5017_TEAM24_CODE/
├── README.md                  # Unified project documentation
├── .env.example               # Unified environment template (DB, Ethereum/Sepolia, Binance Testnet)
├── .gitignore                 # Ignores secrets, virtual environments, node_modules, local DBs
├── requirements.txt           # Unified Python dependencies (backtesting, API, Web3, testing)
│
├── strategy/                  # Quantitative backtesting engine and CLI
│   ├── config.json            # Default backtest configuration
│   ├── engine.py              # Backtrader-based multi-strategy portfolio engine
│   └── run.py                 # CLI runner exporting summary, daily equity, fills, and config
├── backtrader/                # Vendored Backtrader engine for deterministic reproducibility
│
├── blockchain/                # On-chain attestation & independent verification module
│   ├── contracts/             # BacktestRegistry.sol (layered public/private SHA-256 registry)
│   ├── scripts/               # Hardhat deployment script (localhost / Sepolia)
│   ├── test/                  # Solidity contract tests (Hardhat + TypeScript)
│   ├── schemas/               # Canonical JSON schema & public/private report splitting
│   ├── services/              # SHA-256 hash generator, Web3.py client, read-only Verify API
│   ├── cli/                   # Standalone registration CLI & verification service launcher
│   ├── config/                # Network & contract settings
│   └── tests/                 # Python unit & integration tests
│
├── backend/                   # Unified FastAPI application (port 8010)
│   ├── unified_app.py         # Main ASGI entry point (mounts core API + Testnet Stage 2)
│   ├── main.py                # Runs, Marketplace, Blockchain bridge, Auth, Testnet read-only
│   ├── backtest_service.py    # Asynchronous backtest job runner
│   ├── blockchain_service.py  # Layered hash preparation, local check, and on-chain verification
│   ├── database.py            # Dual-backend storage (Neon Postgres or local SQLite)
│   ├── db_config.py           # Storage backend selection via DATABASE_URL
│   ├── auth_service.py        # User registration, login, and bearer session auth
│   ├── marketplace.py         # Shared public strategy listings (Neon Postgres / SQLite)
│   ├── trading_service.py     # Binance Spot Testnet Stage 1 (read-only ping, rules, balances)
│   └── testnet_stage2.py      # Binance Spot Testnet Stage 2 (preview + gated manual confirm)
│
├── frontend/                  # Unified React 19 + TypeScript + Vite + Recharts UI (port 5173)
│   ├── package.json
│   ├── vite.config.ts
│   └── src/                   # 8 workspace views: Strategy Dashboard, Run Backtest, Experiment
│                              # History, Marketplace, Blockchain Verification, Spot Testnet,
│                              # Trading & Orders, and Account
│
├── data/                      # Cleaned Binance Spot daily OHLC datasets (UTC)
│   ├── BTCUSDT_1d.csv         # 365 daily bars (2025-11-01 to 2026-10-31)
│   ├── ETHUSDT_1d.csv         # 365 daily bars (2025-11-01 to 2026-10-31)
│   └── source.json            # Official archive URLs and SHA-256 checksums
│
├── results/                   # Final 60/90 strategy outputs, selection grid, and Sepolia proof
│   ├── effective_config.json  # Effective configuration for the 60/90 run
│   ├── summary.csv            # 5-strategy performance comparison (2026-05-01 to 2026-10-31)
│   ├── daily_net_value.csv    # Daily portfolio equity series
│   ├── trade_fills.csv        # Simulated trade execution log
│   ├── grid-selection-90.csv  # 90-combination rolling volatility grid evaluation results
│   └── sepolia-proof/         # Immutable Sepolia registration & VERIFIED proof bundle
│       ├── provenance.json
│       ├── registration.json
│       ├── verification.json
│       └── run-id.txt
│
└── tests/                     # Backend API, Testnet safety-gate, and unified app test suite
```

---

## Final Adopted Strategy: 60/90 Rolling Volatility Switch (`rolling_volatility_60_90_v1`)

### Portfolio & Execution Rules
- **Assets**: `BTCUSDT` and `ETHUSDT` daily UTC spot bars from Binance Public Data (SHA-256 verified in `data/source.json`).
- **Capital Allocation**: `10,000 USDT` initial capital, split 50/50 between independent BTC and ETH accounts.
- **Execution & Costs**: Signals are determined at day `T` close and simulated at day `T+1` open, with `0.10%` one-way commission and `0.05%` one-way slippage.
- **60/90 Switching Logic**:
  - For each asset independently, compute the sample standard deviation of the most recent **60** daily returns.
  - Compare today's 60-day volatility against the median of the trailing **90** historical volatility observations (up to day `T-1`; requires 151 warmup days).
  - If current volatility is greater than or equal to the 90-day median, follow the **10/30-day SMA Crossover** rule; otherwise follow the **20-day Momentum** rule.

### Why 60/90 Was Selected (90-Combination Grid Evaluation)
Across a 90-combination grid (9 volatility windows x 10 median windows; see `results/grid-selection-90.csv`) evaluated over three 6-month historical windows:
- Only **10 of 90** parameter pairs outperformed the 20-day Momentum benchmark in all three windows.
- **`60/90`** achieved the **highest 3-window mean excess return over Momentum (+11.16 percentage points)**, ranked #1 on the first window (`+24.80%`), avoided grid boundary parameters, and required 30 fewer warmup days than `60/120` (151 vs. 181 days).

| Evaluation Window (UTC) | `60/90` Net Return | 20-day Momentum | Excess vs. Momentum | `60/90` Sharpe | `60/90` Max Drawdown | `60/90` Fills |
|---|---:|---:|---:|---:|---:|---:|
| `2024-11` to `2025-04` | **+24.80%** | +9.94% | **+14.86 pp** | 1.547 | 19.98% | 14 |
| `2025-05` to `2025-10` | **+49.88%** | +32.79% | **+17.09 pp** | 2.061 | 18.28% | 44 |
| `2026-05` to `2026-10` (Primary Showcase) | **+21.81%** | +20.27% | **+1.53 pp** | 1.427 | 8.63% | 34 |
| **3-Window Average** | **+32.16%** | +21.00% | **+11.16 pp** | **1.678** | **15.63%** | **30.7** |

### Primary Showcase Comparison (`2026-05-01` to `2026-10-31`, 184 Days)

From `results/summary.csv`:

| Strategy Mode | Ending Equity (USDT) | Total Return | Annualized Sharpe | Max Drawdown | Simulated Fills |
|---|---:|---:|---:|---:|---:|
| **`rolling_volatility_60_90_v1` (Final)** | **12,180.65** | **+21.81%** | **1.427** | 8.63% | 34 |
| `momentum` (20-day Momentum) | 12,027.32 | +20.27% | 1.343 | **8.37%** | 42 |
| `mixed` (Equal-weight MA + Momentum) | 11,419.98 | +14.20% | 1.128 | 8.47% | 58 |
| `ma` (10/30-day SMA Crossover) | 10,812.64 | +8.13% | 0.734 | 8.57% | 16 |
| `buy_hold` (Buy & Hold Benchmark) | 10,061.71 | +0.62% | 0.238 | 31.17% | 2 |

---

## Strategy Marketplace (Privacy-Preserving & Verifiable)

A core contribution of this framework is a two-sided **Strategy Marketplace** that bridges **Strategy Providers** and **Strategy Seekers (Buyers)** without requiring providers to reveal proprietary alpha before licensing:

### How It Works
1. **Provider Side (Backtest, Commit & Publish)**:
   - Runs a deterministic backtest off-chain and computes two layered SHA-256 fingerprints:
     - `result_hash` over the **public report** (performance summary + daily equity curve).
     - `strategy_commitment` over the **private report** (strategy parameters + trade-level fills).
   - Registers `(runId, resultHash, strategyCommitment)` on Ethereum (`BacktestRegistry.sol`) and publishes only the **public report** and metadata to the shared `strategy_listings` directory (`backend/marketplace.py`), backed by **Neon Postgres** for cross-device visibility (with automatic local SQLite fallback).
2. **Seeker / Buyer Side (Browse & Independent Verification)**:
   - Opens the dedicated **Marketplace** view in the React console (`frontend/src/Marketplace.tsx`), which renders each strategy listing as an interactive card featuring:
     - Provider attribution, strategy title, and `run_id`.
     - Strategy performance comparison table (**Total Return**, **Sharpe**, **Max Drawdown**, **Final Equity**).
     - Interactive multi-series daily equity curve chart (`Recharts`).
     - Displayed `result_hash` and a one-click **Verify** action that calls the read-only verification service to recompute the hash against the Sepolia smart contract, displaying a live status badge (`Verified`, `Mismatch`, or `Not on chain`).
3. **What Buyers Can Verify Before Licensing**:
   - Buyers can independently confirm that the published performance metrics and daily equity curve match the exact version committed on-chain—and detect even a `1 USDT` post-hoc alteration (`HASH_MISMATCH`)—while strategy parameters and trade fills remain private locally and cryptographically bound via `strategy_commitment`.

### Curated Live Marketplace Stalls (Simulated Multi-Provider Ecosystem)

To demonstrate a realistic multi-provider marketplace, we populated the shared Neon Marketplace with **6 curated stalls** evaluated on the identical `BTCUSDT`/`ETHUSDT` dataset (`2026-05-01` to `2026-10-31`, `10,000 USDT`, `0.10%` commission, `0.05%` slippage) and anchored on Ethereum Sepolia:
- **Stall #1** showcases our team's flagship **Rolling Volatility Switch (60/90)** strategy (`VERIFIED`).
- **Stall #2** is a dedicated **Tamper Audit Demo** whose off-chain public equity was intentionally altered by `+1 USDT` after on-chain registration, proving live on-chain tamper detection (`HASH_MISMATCH`).
- **Stalls #3–#6** backtest classic open-source strategies (**MACD Crossover**, **Donchian Channel Breakout**, **RSI(14) Mean Reversion**, and **Bollinger Bands Reversion**) to simulate independent third-party strategy providers with diverse risk/return profiles (`VERIFIED`).

| # | Marketplace Stall | Simulated Provider | Strategy Family | Run ID | Sepolia Verify Status |
|---|---|---|---|---|---|
| 1 | **Rolling Volatility Switch (60/90)** | Team 24 Quant | Adaptive Volatility Regime Switch (Team Flagship) | `run-20261203T033135Z-3d56deaf` | `VERIFIED` |
| 2 | **Tamper Demo (Altered +1 USDT)** | Tamper Audit Demo | Post-hoc Tamper Detection Proof | `run-20261202T023356Z-0ce9d520` | `HASH_MISMATCH` |
| 3 | **MACD Crossover (12/26/9)** | MomentumFlow Desk | Open-Source Exponential Momentum | `run-20261205T044732Z-0f0064e1` | `VERIFIED` |
| 4 | **Donchian Channel Breakout (20/10)** | TurtleQuant Studio | Open-Source Turtle Channel Breakout | `run-20261205T044632Z-dce1e476` | `VERIFIED` |
| 5 | **RSI(14) Mean Reversion** | AlphaMean Labs | Open-Source Wilder RSI Mean Reversion | `run-20261202T075358Z-8177fea3` | `VERIFIED` |
| 6 | **Bollinger Bands Reversion (20, 2σ)** | SigmaBand Research | Open-Source Statistical Mean Reversion | `run-20261205T044657Z-da5832a4` | `VERIFIED` |

---

## On-Chain Attestation & Sepolia Proof

`blockchain/contracts/BacktestRegistry.sol` implements an immutable, append-only layered registry:
- **`resultHash`**: `SHA-256(canonical JSON of public summary + daily equity)` — verifiable by any seeker on the Marketplace.
- **`strategyCommitment`**: `SHA-256(canonical JSON of private config + trade fills)` — commits the provider to the exact strategy parameters and fills without public disclosure.

### Verified Sepolia Record (`results/sepolia-proof/`)
- **Run ID**: `run-20261203T033135Z-3d56deaf`
- **Network**: Ethereum Sepolia (Chain ID `11155111`)
- **Contract Address**: `0xaB02797A4c287f729d769D43f412467dA81fbaB2`
- **Transaction Hash**: `0x16df4338a3df8528113ee0aee7c7d717a7ae85f0bec923439f8c6ce8f4456251`
- **Block Number**: `12260738` (`2026-12-03T03:36:00Z`)
- **Public `result_hash`**: `e6973f5069489e3e7826a1fb38b1edcb46440a2ed164b193333112c2e1be2713`
- **Private `strategy_commitment`**: `ce8e3979faa20df81278f53de3db1f02331e9b9f0100bf23ccbf71748afc2b3b`
- **Independent Verification Status**: `VERIFIED`

---

## Quick Start

### Prerequisites
- Python 3.11+
- Node.js 20+ and npm

### 1. Environment Setup

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
cp .env.example .env
```

Edit the root `.env` file to add your shared Neon `DATABASE_URL` and Sepolia `BLOCKCHAIN_NETWORK=sepolia` / `SEPOLIA_RPC_URL` (and `SEPOLIA_PRIVATE_KEY` only if registering new runs). Both the FastAPI backend and the blockchain verification service automatically read the root `.env`, and the shared public Sepolia contract metadata is already included at `blockchain/deployments/sepolia.json`.

### 2. Start Services (3 Terminals)

**Terminal 1 — Unified FastAPI Backend (Port 8010)**  
Set `ENABLE_CHAIN_REGISTRATION=0` for read-only/verification demos, or `1` when registering new strategies on Sepolia:

```bash
source .venv/bin/activate
ENABLE_CHAIN_REGISTRATION=0 \
ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION=0 \
B_VERIFY_URL=http://127.0.0.1:8001 \
python -m uvicorn backend.unified_app:app --host 127.0.0.1 --port 8010
```

- Health check: `http://127.0.0.1:8010/health` (returns `"auth_backend": "neon"` when `DATABASE_URL` is configured)
- Interactive OpenAPI docs: `http://127.0.0.1:8010/docs`

**Terminal 2 — Read-Only Blockchain Verification Service (Port 8001)**

```bash
source .venv/bin/activate
python -m uvicorn blockchain.services.verification_service:app --host 127.0.0.1 --port 8001
```

**Terminal 3 — React Frontend (Port 5173)**

```bash
cd frontend
npm ci
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open `http://127.0.0.1:5173/` in your browser.

### 3. Register a New Backtest On-Chain & Publish to Marketplace (Provider Workflow)

Ensure Terminal 1 is started with `ENABLE_CHAIN_REGISTRATION=1` and your root `.env` includes `DATABASE_URL`, `BLOCKCHAIN_NETWORK=sepolia`, `SEPOLIA_RPC_URL`, and `SEPOLIA_PRIVATE_KEY`:

1. **Run a backtest** in the React UI (**Run Backtest** -> review & submit) and wait until its status is `completed` in **Experiment History**. Copy its `<run_id>`.
2. **Prepare layered hashes locally** (splits the report into public summary/equity and private config/fills):
   ```bash
   curl -X POST http://127.0.0.1:8010/runs/<run_id>/blockchain/prepare
   ```
3. **Register on Sepolia & publish to Marketplace** (always use this backend endpoint rather than the standalone CLI so the public half is also published to Neon Marketplace):
   ```bash
   curl -X POST http://127.0.0.1:8010/runs/<run_id>/blockchain/register \
     -H 'Content-Type: application/json' \
     -d '{"confirm": true}'
   ```
4. **Verify as a seeker**: open **Marketplace** in the UI, select the stall, and click **Verify** (or call `POST http://127.0.0.1:8010/marketplace/listings/<run_id>/verify`).

### 4. Optional: Solidity Contract Compilation & Tests

```bash
cd blockchain
npm install
npm run compile
npm test
```

---

## Testing & Verification

```bash
# Backend & API integration tests (uses mocks for external Testnet endpoints)
python -m pytest tests -q

# Blockchain Python unit tests
python -m pytest blockchain/tests -q

# Frontend production build & lint
cd frontend
npm run build
npm run lint
```

---

## Security & Hygiene Notes

- No real API keys, private keys, `.env` files, or local SQLite databases are included in this repository.
- `ENABLE_CHAIN_REGISTRATION` and `ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION` default to `0` (disabled).
- Binance integration targets `https://testnet.binance.vision` exclusively; never configure production exchange keys.
