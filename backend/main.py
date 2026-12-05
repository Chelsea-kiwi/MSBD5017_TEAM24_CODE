"""Member C REST API: A backtests + SQLite + B fingerprints."""
from __future__ import annotations

from contextlib import asynccontextmanager
from concurrent.futures import ThreadPoolExecutor
import asyncio
from datetime import date
from pathlib import Path
import json

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, model_validator

from backend import auth_service, backtest_service, blockchain_service, database, trading_service

ROOT = Path(__file__).resolve().parents[1]


@asynccontextmanager
async def lifespan(app: FastAPI):
    database.init_db()

    # Local course-project worker: run Backtrader in a separate thread.
    # Crucially, the HTTP submission request no longer waits for the calculation.
    # Use one worker to avoid concurrent Backtrader jobs competing for resources.
    for previous in database.list_runs():
        if previous["status"] in {"queued", "running"}:
            database.update_run(
                previous["run_id"],
                status="failed",
                finished_at=database.now_utc(),
                error_message="Interrupted by backend restart; submit a new run.",
            )

    app.state.backtest_executor = ThreadPoolExecutor(
        max_workers=1,
        thread_name_prefix="course-backtest",
    )
    try:
        yield
    finally:
        # Finish any in-progress backtest during a graceful server shutdown.
        app.state.backtest_executor.shutdown(wait=True)


app = FastAPI(
    title="5017 Group Project — Member C Integration",
    version="0.2.0",
    description="A: Backtesting | B: Blockchain | C: Backend & Dashboard",
    lifespan=lifespan,
)


class BacktestRequest(BaseModel):
    mode: str = "all"
    start_date: date = date(2026, 5, 1)
    end_date: date = date(2026, 10, 31)
    initial_cash: float = Field(default=10000, gt=0)
    commission_rate: float = Field(default=0.001, ge=0, lt=1)
    slippage_rate: float = Field(default=0.0005, ge=0, lt=1)
    ma_short: int = Field(default=10, ge=1)
    ma_long: int = Field(default=30, ge=1)
    momentum_days: int = Field(default=20, ge=1)
    rolling_volatility_return_days: int = Field(default=60, ge=2)
    rolling_volatility_median_days: int = Field(default=90, ge=1)

    @model_validator(mode="after")
    def validate_options(self):
        from strategy.engine import MODE_SLEEVES

        if self.mode != "all" and self.mode not in MODE_SLEEVES:
            raise ValueError("Unknown strategy mode")
        if self.start_date > self.end_date:
            raise ValueError("Start date must be on/before end date")
        if self.ma_short >= self.ma_long:
            raise ValueError("ma_short must be smaller than ma_long")
        return self


class ChainConfirm(BaseModel):
    confirm: bool = False


class RegisterRequest(BaseModel):
    username: str
    password: str
    display_name: str | None = None
    role: str = "seeker"


class LoginRequest(BaseModel):
    username: str
    password: str


def bearer_token(authorization: str | None) -> str | None:
    if not authorization:
        return None
    scheme, _, value = authorization.partition(" ")
    if scheme.lower() != "bearer" or not value.strip():
        return None
    return value.strip()


def require_run(run_id: str) -> dict:
    record = database.get_run(run_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    return record


def require_completed(run_id: str) -> dict:
    record = require_run(run_id)
    if record["status"] != "completed":
        raise HTTPException(status_code=409, detail="Run is not completed yet")
    return record


# Sync `def` routes use AnyIO's shared worker threadpool. On the user's Mac
# that pool has been intermittently unresponsive. For these small local reads,
# async route handlers avoid that dependency. Long network/chain operations
# still run outside the event loop via asyncio.to_thread().
@app.get("/health")
async def health():
    return {
        "status": "ok",
        "project": "5017",
        "module": "C",
        "auth_backend": auth_service.auth_backend_name(),
    }


@app.get("/auth/status")
async def auth_status():
    return {
        "auth_backend": auth_service.auth_backend_name(),
        "detail": (
            "Neon Postgres (DATABASE_URL)"
            if auth_service.auth_backend_name() == "neon"
            else "Local SQLite (c_data/auth.sqlite3)"
        ),
    }


@app.post("/auth/register", status_code=201)
async def auth_register(payload: RegisterRequest):
    try:
        auth_service.register_user(
            payload.username,
            payload.password,
            payload.display_name,
            payload.role,
        )
        # Auto-login after register so the Account page can stay signed in.
        return auth_service.login_user(payload.username, payload.password)
    except auth_service.AuthError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/auth/login")
async def auth_login(payload: LoginRequest):
    try:
        return auth_service.login_user(payload.username, payload.password)
    except auth_service.AuthError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc


@app.post("/auth/logout")
async def auth_logout(authorization: str | None = Header(default=None)):
    auth_service.logout_user(bearer_token(authorization))
    return {"ok": True}


@app.get("/auth/me")
async def auth_me(authorization: str | None = Header(default=None)):
    user = await asyncio.to_thread(auth_service.get_user_by_token, bearer_token(authorization))
    if user is None:
        raise HTTPException(status_code=401, detail="Not signed in")
    return user


@app.get("/auth/profiles")
async def auth_profiles():
    return await asyncio.to_thread(auth_service.list_public_profiles)


@app.get("/config")
async def default_config():
    return json.loads((ROOT / "strategy" / "config.json").read_text(encoding="utf-8"))


@app.get("/runs")
async def list_runs():
    return database.list_runs()


@app.get("/runs/{run_id}")
async def get_run(run_id: str):
    return require_run(run_id)


@app.post("/runs", status_code=202)
async def submit_run(request: BacktestRequest):
    # Create a run record first, return HTTP 202 immediately, then run A's CLI
    # independently in an executor. The page polls GET /runs/{run_id}.
    try:
        record = backtest_service.create_experiment(request.model_dump(mode="json"))
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    try:
        app.state.backtest_executor.submit(
            backtest_service.run_experiment,
            record["run_id"],
        )
    except RuntimeError as exc:
        database.update_run(
            record["run_id"],
            status="failed",
            finished_at=database.now_utc(),
            error_message=f"Could not schedule job: {exc}",
        )
        raise HTTPException(status_code=503, detail="Backtest worker unavailable") from exc
    return record


@app.get("/runs/{run_id}/results/{kind}")
async def get_results(run_id: str, kind: str):
    record = require_completed(run_id)
    if kind not in {"summary", "equity", "trades", "config"}:
        raise HTTPException(status_code=404, detail="Unknown result kind")
    try:
        return backtest_service.read_results(record, kind)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=500, detail=f"Cannot load results: {exc}") from exc


@app.post("/runs/{run_id}/blockchain/prepare")
async def prepare_report(run_id: str):
    record = require_completed(run_id)
    try:
        return blockchain_service.prepare(run_id, record)
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.get("/runs/{run_id}/blockchain/local-check")
async def local_check(run_id: str):
    record = require_completed(run_id)
    try:
        return blockchain_service.local_check(record)
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/runs/{run_id}/blockchain/register")
async def register_on_chain(run_id: str, payload: ChainConfirm):
    if not payload.confirm:
        raise HTTPException(status_code=400, detail="Explicit confirmation is required")
    record = require_completed(run_id)
    try:
        return await asyncio.to_thread(blockchain_service.register_on_chain, run_id, record)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (OSError, RuntimeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=503, detail=f"Blockchain registration failed: {exc}") from exc


@app.post("/runs/{run_id}/blockchain/verify")
async def verify_on_chain(run_id: str):
    record = require_completed(run_id)
    try:
        return await asyncio.to_thread(blockchain_service.verify_on_chain, record)
    except ConnectionError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


# Binance Spot Testnet stage 1: READ-ONLY endpoints.
# Each network request runs outside FastAPI's event loop.
@app.get("/testnet/ping")
async def testnet_ping():
    try:
        return await asyncio.to_thread(trading_service.ping)
    except trading_service.TestnetError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.get("/testnet/symbol/{symbol}")
async def testnet_symbol(symbol: str):
    try:
        return await asyncio.to_thread(trading_service.symbol_info, symbol.upper())
    except trading_service.TestnetError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/testnet/account")
async def testnet_account():
    try:
        return await asyncio.to_thread(trading_service.account_balances)
    except trading_service.TestnetError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


# Marketplace: seekers browse and verify providers' public listings.
# Public listings contain performance + equity only; never strategy config.
@app.get("/marketplace/listings")
async def marketplace_listings():
    from backend import marketplace
    items = await asyncio.to_thread(marketplace.list_listings)
    return [marketplace.to_listing_card(item) for item in items]


@app.get("/marketplace/listings/{run_id}")
async def marketplace_listing(run_id: str):
    from backend import marketplace
    listing = await asyncio.to_thread(marketplace.get_listing, run_id)
    if listing is None:
        raise HTTPException(status_code=404, detail="Listing not found")
    return marketplace.to_listing_detail(listing)


@app.post("/marketplace/listings/{run_id}/verify")
async def marketplace_verify(run_id: str):
    from backend import marketplace
    listing = await asyncio.to_thread(marketplace.get_listing, run_id)
    if listing is None:
        raise HTTPException(status_code=404, detail="Listing not found")
    try:
        chain_res = await asyncio.to_thread(
            blockchain_service.verify_public_report,
            run_id,
            listing["public_report"],
        )
    except ConnectionError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    computed = chain_res.get("computed_hash") or ""
    stored = listing.get("result_hash") or ""
    chain_status = chain_res.get("status")
    local_ok = bool(computed and stored and computed == stored)
    chain_ok = chain_status == "VERIFIED"
    if local_ok and chain_ok:
        local_status = "PUBLIC_MATCH"
    elif chain_status == "HASH_MISMATCH" or not local_ok:
        local_status = "HASH_MISMATCH"
    else:
        local_status = chain_status or "RECORD_NOT_FOUND"
    return {
        "run_id": run_id,
        "status": chain_status,
        "computed_hash": computed,
        "computed_public_hash": computed,
        "on_chain_hash": chain_res.get("on_chain_hash"),
        "stored_result_hash": stored,
        "strategy_commitment": listing.get("strategy_commitment"),
        "local_status": local_status,
        "chain": {
            "status": chain_status,
            "on_chain_hash": chain_res.get("on_chain_hash"),
        },
        "note": (
            "Public summary and equity match the immutable Sepolia commitment."
            if local_status == "PUBLIC_MATCH"
            else "Public report does not match the on-chain or stored fingerprint."
        ),
    }
