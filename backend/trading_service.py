"""Read-only integration with Binance Spot Testnet.

This module NEVER sends orders and NEVER calls production Binance endpoints.
Official docs: https://github.com/binance/binance-spot-api-docs

Credentials are optional for public endpoints. Private keys must be TESTNET API
credentials, NOT Hardhat private keys, and are never returned in the API.
"""
from __future__ import annotations

import hashlib
import hmac
import os
from pathlib import Path
import time
from urllib.parse import urlencode

import requests

ROOT = Path(__file__).resolve().parents[1]
BASE_URL = "https://testnet.binance.vision"  # Hardcoded safety boundary.
SYMBOLS = {"BTCUSDT", "ETHUSDT"}
TIMEOUT_SECONDS = 8


class TestnetError(Exception):
    """Safe, user-facing testnet request error."""


def _load_credentials() -> tuple[str, str]:
    """Load only local testnet keys; .env.testnet is gitignored."""
    try:
        from dotenv import load_dotenv
    except ImportError as exc:
        raise TestnetError(
            "Install python-dotenv: python -m pip install -r requirements-c.txt"
        ) from exc

    load_dotenv(ROOT / ".env.testnet", override=False)
    key = os.getenv("BINANCE_TESTNET_API_KEY", "").strip()
    secret = os.getenv("BINANCE_TESTNET_API_SECRET", "").strip()
    if not key or not secret:
        raise TestnetError(
            "Testnet API keys not configured. Fill .env.testnet with the "
            "TESTNET API key and secret. Do not use Hardhat keys or live Binance keys."
        )
    return key, secret


def _request(path: str, *, params: dict | str | None = None, key: str | None = None) -> dict:
    if not path.startswith("/api/v3/"):
        raise TestnetError("Only Binance Spot Testnet /api/v3 endpoints are allowed")

    headers = {"X-MBX-APIKEY": key} if key else {}
    try:
        response = requests.get(
            BASE_URL + path, params=params, headers=headers, timeout=TIMEOUT_SECONDS
        )
    except requests.RequestException as exc:
        # Never reveal any URL that might contain an HMAC signature.
        raise TestnetError(
            "Cannot connect to Binance Spot Testnet. Check your internet connection, "
            "regional access and the official testnet service status."
        ) from exc

    if not response.ok:
        try:
            error = response.json()
            code = error.get("code", response.status_code)
            message = str(error.get("msg", "request failed"))[:250]
        except (ValueError, AttributeError):
            code = response.status_code
            message = "request failed"
        raise TestnetError(f"Binance Spot Testnet error {code}: {message}")

    try:
        data = response.json()
    except ValueError as exc:
        raise TestnetError("Testnet returned an invalid JSON response") from exc
    if not isinstance(data, dict):
        raise TestnetError("Unexpected Testnet JSON response")
    return data


def ping() -> dict:
    _request("/api/v3/ping")
    server_time = _request("/api/v3/time")
    return {
        "status": "reachable",
        "environment": "Binance Spot Testnet",
        "base_url": BASE_URL,
        "server_time_ms": server_time["serverTime"],
        "orders_enabled": False,
    }


def symbol_info(symbol: str) -> dict:
    if symbol not in SYMBOLS:
        raise TestnetError("Only BTCUSDT and ETHUSDT are supported in this project")
    raw = _request("/api/v3/exchangeInfo", params={"symbol": symbol})
    symbols = raw.get("symbols", [])
    if not symbols:
        raise TestnetError(f"Testnet did not return trading rules for {symbol}")
    info = symbols[0]
    relevant = {
        item["filterType"]: item
        for item in info.get("filters", [])
        if item.get("filterType") in {
            "LOT_SIZE", "MARKET_LOT_SIZE", "MIN_NOTIONAL", "NOTIONAL"
        }
    }
    return {
        "symbol": info.get("symbol", symbol),
        "status": info.get("status"),
        "base_asset": info.get("baseAsset"),
        "quote_asset": info.get("quoteAsset"),
        "order_types": info.get("orderTypes", []),
        "filters": relevant,
        "orders_enabled": False,
    }


def account_balances() -> dict:
    key, secret = _load_credentials()

    # Signed Spot REST endpoint; the signature is never stored or returned.
    arguments = {
        "timestamp": int(time.time() * 1000),
        "recvWindow": 5000,
    }
    query = urlencode(arguments)
    signature = hmac.new(
        secret.encode("utf-8"), query.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    result = _request(
        "/api/v3/account",
        params=query + "&signature=" + signature,
        key=key,
    )
    balances = [
        {"asset": row["asset"], "free": row["free"], "locked": row["locked"]}
        for row in result.get("balances", [])
        if float(row.get("free", 0)) > 0 or float(row.get("locked", 0)) > 0
    ]
    return {
        "environment": "Binance Spot Testnet",
        "can_trade": bool(result.get("canTrade", False)),
        "balances": balances,
        "orders_enabled": False,
    }
