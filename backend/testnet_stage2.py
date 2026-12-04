"""
5017 Stage 2: Binance SPOT TESTNET demo orders.
- Testnet URL is deliberately hard-coded: NEVER production.
- PREVIEW calls Binance /order/test; it does not place an order.
- CONFIRM is explicitly gated and creates one real *testnet* order.
- Each intent has a unique clientOrderId and is single-use.
- Failed/ambiguous submissions are NOT retried automatically.
- No credentials are sent to Streamlit or saved to SQLite.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import closing
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Literal, Optional
from urllib.parse import urlencode

import requests
from fastapi import APIRouter, FastAPI, HTTPException
from pydantic import BaseModel

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DB_PATH = PROJECT_ROOT / "c_data" / "spot_testnet_orders.sqlite3"
TESTNET_BASE = "https://testnet.binance.vision"
SYMBOLS = {"BTCUSDT", "ETHUSDT"}
MIN_DEMO_USDT = Decimal("6.00")
MAX_DEMO_USDT = Decimal("20.00")
INTENT_TTL_SECONDS = 600
CONFIRMATION = "CONFIRM TESTNET ORDER"

router = APIRouter(prefix="/stage2", tags=["Stage 2 / Spot Testnet"])
class PreviewBody(BaseModel):
    symbol: Literal["BTCUSDT", "ETHUSDT"] = "BTCUSDT"
    quote_usdt: Decimal = Decimal("10.00")
    run_id: Optional[str] = None


class ConfirmBody(BaseModel):
    intent_id: str
    confirmation: str


class BinanceProblem(Exception):
    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


def _settings() -> dict[str, str]:
    """Read local values without placing secrets in HTTP responses."""
    values = {}
    file_path = PROJECT_ROOT / ".env.testnet"
    if file_path.is_file():
        for original in file_path.read_text(encoding="utf-8").splitlines():
            line = original.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key, value = key.strip(), value.strip()
            if value and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            values[key] = value
    # Actual environment variables take priority over file values.
    values.update(os.environ)
    return values


def _credentials() -> tuple[str, str]:
    cfg = _settings()
    key = cfg.get("BINANCE_TESTNET_API_KEY", "").strip()
    secret = cfg.get("BINANCE_TESTNET_API_SECRET", "").strip()
    if not key or not secret:
        raise HTTPException(
            status_code=400,
            detail="Missing BINANCE_TESTNET_API_KEY / BINANCE_TESTNET_API_SECRET in .env.testnet",
        )
    return key, secret


def _enabled() -> bool:
    return _settings().get("ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION") == "1"


def _binance(method: str, path: str, params: dict | None = None, signed: bool = False):
    """Make a request ONLY to specific Binance Testnet REST endpoints."""
    valid_endpoints = {
        ("GET", "/api/v3/exchangeInfo"),
        ("GET", "/api/v3/account"),
        ("POST", "/api/v3/order/test"),
        ("POST", "/api/v3/order"),
        ("GET", "/api/v3/order"),
    }
    if (method, path) not in valid_endpoints:
        raise ValueError("Blocked: unexpected endpoint")
    url = TESTNET_BASE + path  # NO environment override
    parameters = dict(params or {})
    headers = {"User-Agent": "5017-edu-testnet-stage2/1.0"}
    if signed:
        key, secret = _credentials()
        parameters["recvWindow"] = 5000
        parameters["timestamp"] = int(time.time() * 1000)
        payload = urlencode(parameters)
        signature = hmac.new(
            secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        encoded = payload + "&signature=" + signature
        headers["X-MBX-APIKEY"] = key
        kwargs = {"params": encoded} if method == "GET" else {"data": encoded}
    else:
        kwargs = {"params": parameters} if method == "GET" else {"data": parameters}
    if method == "POST":
        headers["Content-Type"] = "application/x-www-form-urlencoded"

    try:
        response = requests.request(
            method, url, headers=headers, timeout=(4, 12), **kwargs
        )
    except requests.RequestException as exc:
        # Do not include a signed URL or credentials in an exception message.
        raise BinanceProblem("Binance Testnet network/timeout error") from exc
    try:
        data = response.json()
    except ValueError:
        data = {}
    if response.status_code >= 400:
        code = data.get("code", "HTTP") if isinstance(data, dict) else "HTTP"
        msg = data.get("msg", "Exchange rejected request") if isinstance(data, dict) else "Exchange rejected request"
        raise BinanceProblem(f"Binance error {code}: {str(msg)[:180]}")
    return data


def _db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=10000")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS spot_testnet_orders (
            intent_id TEXT PRIMARY KEY,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            run_id TEXT,
            symbol TEXT NOT NULL,
            side TEXT NOT NULL,
            order_type TEXT NOT NULL,
            quote_usdt TEXT NOT NULL,
            client_order_id TEXT UNIQUE NOT NULL,
            status TEXT NOT NULL,
            exchange_order_id TEXT,
            executed_qty TEXT,
            spent_quote_qty TEXT,
            last_error TEXT,
            response_json TEXT
        )
        """
    )
    conn.commit()
    return conn


def _public(row: sqlite3.Row) -> dict:
    keys = (
        "intent_id", "created_at", "expires_at", "updated_at", "run_id",
        "symbol", "side", "order_type", "quote_usdt", "client_order_id",
        "status", "exchange_order_id", "executed_qty", "spent_quote_qty",
        "last_error",
    )
    return {k: row[k] for k in keys}


def _get(intent_id: str) -> dict:
    with closing(_db()) as conn:
        row = conn.execute(
            "SELECT * FROM spot_testnet_orders WHERE intent_id=?", (intent_id,)
        ).fetchone()
    if row is None:
        raise HTTPException(404, "Unknown intent_id")
    return _public(row)


def _validate(body: PreviewBody) -> tuple[str, str, Optional[str]]:
    try:
        amount = Decimal(str(body.quote_usdt))
    except InvalidOperation:
        raise HTTPException(400, "Invalid quote_usdt")
    if (
        not amount.is_finite()
        or amount < MIN_DEMO_USDT
        or amount > MAX_DEMO_USDT
        or amount.as_tuple().exponent < -2
    ):
        raise HTTPException(400, "Demo amount must be 6.00–20.00 USDT, at most 2 decimals")
    if body.symbol not in SYMBOLS:
        raise HTTPException(400, "Only BTCUSDT / ETHUSDT allowed")
    run_id = body.run_id.strip() if body.run_id else None
    if run_id and (len(run_id) > 100 or not re.fullmatch(r"[A-Za-z0-9_-]+", run_id)):
        raise HTTPException(400, "run_id must be <=100 letters, digits, underscores or hyphens")
    return body.symbol, format(amount, ".2f"), run_id


def _check_rules_and_balance(symbol: str, amount: str):
    info = _binance("GET", "/api/v3/exchangeInfo", {"symbol": symbol})
    symbols = info.get("symbols", []) if isinstance(info, dict) else []
    if len(symbols) != 1:
        raise HTTPException(400, "Symbol not found on Binance Spot Testnet")
    rules = symbols[0]
    if rules.get("status") != "TRADING":
        raise HTTPException(400, "Selected symbol is not TRADING")
    if "MARKET" not in rules.get("orderTypes", []):
        raise HTTPException(400, "MARKET orders are not supported for selected symbol")
    if rules.get("quoteOrderQtyMarketAllowed") is not True:
        raise HTTPException(400, "MARKET quoteOrderQty is not permitted for selected symbol")
    if rules.get("quoteAsset") != "USDT":
        raise HTTPException(400, "This demo supports quote asset USDT only")
    for f in rules.get("filters", []):
        apply = f.get("applyToMarket", f.get("applyMinToMarket", True))
        if f.get("filterType") in ("MIN_NOTIONAL", "NOTIONAL") and apply:
            value = f.get("minNotional")
            if value and Decimal(amount) < Decimal(str(value)):
                raise HTTPException(400, f"Amount below testnet minNotional {value} USDT")
    account = _binance("GET", "/api/v3/account", signed=True)
    if not account.get("canTrade"):
        raise HTTPException(400, "Testnet account canTrade is false")
    balances = account.get("balances", [])
    usdt_free = next((b.get("free", "0") for b in balances if b.get("asset") == "USDT"), "0")
    if Decimal(str(usdt_free)) < Decimal(amount):
        raise HTTPException(400, "Insufficient free virtual USDT balance")
    return usdt_free


@router.get("/info")
def info():
    return {
        "environment": "Binance Spot Testnet ONLY",
        "base_url": TESTNET_BASE,
        "submit_enabled": _enabled(),
        "quote_min_usdt": str(MIN_DEMO_USDT),
        "quote_max_usdt": str(MAX_DEMO_USDT),
        "preview_no_order": True,
        "db": "c_data/spot_testnet_orders.sqlite3",
    }


@router.post("/preview")
def preview(body: PreviewBody):
    """Safely test an order with Binance. Does NOT create an exchange order."""
    symbol, amount, run_id = _validate(body)
    try:
        _check_rules_and_balance(symbol, amount)
        intent_id = secrets.token_hex(12)
        client_id = "C5017_" + secrets.token_hex(12)  # <= 36 characters, unique
        request = {
            "symbol": symbol, "side": "BUY", "type": "MARKET",
            "quoteOrderQty": amount, "newClientOrderId": client_id,
        }
        _binance("POST", "/api/v3/order/test", request, signed=True)
    except BinanceProblem as exc:
        raise HTTPException(502, exc.message) from None
    now = int(time.time())
    with closing(_db()) as conn:
        conn.execute(
            """INSERT INTO spot_testnet_orders
            (intent_id,created_at,expires_at,updated_at,run_id,symbol,side,
             order_type,quote_usdt,client_order_id,status)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (intent_id, now, now + INTENT_TTL_SECONDS, now, run_id,
             symbol, "BUY", "MARKET", amount, client_id, "PREPARED"),
        )
        conn.commit()
    result = _get(intent_id)
    result["preflight"] = "PASSED: Binance /api/v3/order/test (NO order placed)"
    return result


@router.post("/confirm")
def confirm(body: ConfirmBody):
    """Single-use, manually confirmed *testnet* order submission."""
    if not _enabled():
        raise HTTPException(
            403, "Order submission disabled. Set ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION=1 locally."
        )
    if body.confirmation != CONFIRMATION:
        raise HTTPException(400, "Explicit confirmation phrase does not match")

    now = int(time.time())
    with closing(_db()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT * FROM spot_testnet_orders WHERE intent_id=?", (body.intent_id,)
        ).fetchone()
        if row is None:
            conn.rollback()
            raise HTTPException(404, "Unknown intent_id")
        if row["status"] != "PREPARED":
            conn.rollback()
            raise HTTPException(409, "This intent was already used; NEVER click again")
        if row["expires_at"] <= now:
            conn.rollback()
            raise HTTPException(409, "Preview expired: run a new preview")
        conn.execute(
            """UPDATE spot_testnet_orders SET status='SUBMITTING',
               updated_at=? WHERE intent_id=?""", (now, body.intent_id)
        )
        conn.commit()
        order_params = {
            "symbol": row["symbol"], "side": row["side"], "type": row["order_type"],
            "quoteOrderQty": row["quote_usdt"],
            "newClientOrderId": row["client_order_id"],
            "newOrderRespType": "RESULT",
        }

    # Never silently retry a signed POST; timeout may mean exchange accepted it.
    try:
        response = _binance("POST", "/api/v3/order", order_params, signed=True)
    except (BinanceProblem, HTTPException) as exc:
        message = exc.message if isinstance(exc, BinanceProblem) else str(exc.detail)
        with closing(_db()) as conn:
            conn.execute(
                """UPDATE spot_testnet_orders SET status='UNKNOWN', last_error=?,
                   updated_at=? WHERE intent_id=?""",
                (message[:250], int(time.time()), body.intent_id),
            )
            conn.commit()
        raise HTTPException(
            502,
            "Order submission status uncertain or rejected. DO NOT submit again. "
            "Inspect history and use Refresh/Recover status.",
        ) from None

    with closing(_db()) as conn:
        conn.execute(
            """UPDATE spot_testnet_orders SET status=?, exchange_order_id=?,
               executed_qty=?, spent_quote_qty=?, response_json=?, last_error=NULL,
               updated_at=? WHERE intent_id=?""",
            (
                str(response.get("status", "UNKNOWN")),
                str(response.get("orderId", "")),
                str(response.get("executedQty", "0")),
                str(response.get("cummulativeQuoteQty", "0")),
                json.dumps(response, ensure_ascii=False),
                int(time.time()),
                body.intent_id,
            ),
        )
        conn.commit()
    return _get(body.intent_id)


@router.get("/orders")
def orders(limit: int = 30):
    limit = min(max(int(limit), 1), 100)
    with closing(_db()) as conn:
        rows = conn.execute(
            "SELECT * FROM spot_testnet_orders ORDER BY created_at DESC LIMIT ?", (limit,)
        ).fetchall()
    return [_public(row) for row in rows]


@router.post("/orders/{intent_id}/refresh")
def refresh(intent_id: str):
    existing = _get(intent_id)
    if existing["status"] == "PREPARED":
        raise HTTPException(400, "This is a preview only; no exchange order exists")
    try:
        data = _binance(
            "GET", "/api/v3/order",
            {"symbol": existing["symbol"], "origClientOrderId": existing["client_order_id"]},
            signed=True,
        )
    except BinanceProblem as exc:
        # A 'no such order' response following a timeout is not proof
        # that the original POST cannot still be processed.
        raise HTTPException(502, f"Could not reconcile safely: {exc.message}") from None
    with closing(_db()) as conn:
        conn.execute(
            """UPDATE spot_testnet_orders SET status=?, exchange_order_id=?,
               executed_qty=?, spent_quote_qty=?, response_json=?, last_error=NULL,
               updated_at=? WHERE intent_id=?""",
            (
                str(data.get("status", "UNKNOWN")),
                str(data.get("orderId", "")),
                str(data.get("executedQty", "0")),
                str(data.get("cummulativeQuoteQty", "0")),
                json.dumps(data, ensure_ascii=False),
                int(time.time()),
                intent_id,
            ),
        )
        conn.commit()
    return _get(intent_id)


@router.get("/health")
def health():
    return {"status": "ok", "module": "spot-testnet-stage2", "orders_sent_on_startup": False}


# Include routes only AFTER their decorators have registered them.
app = FastAPI(title="5017 Spot Testnet Stage 2 (isolated)")
app.include_router(router)
