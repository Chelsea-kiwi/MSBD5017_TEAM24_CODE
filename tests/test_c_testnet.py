"""Mock-only Testnet connector tests: never make network calls or place orders."""
from __future__ import annotations

from pathlib import Path
import hashlib
import hmac
from urllib.parse import parse_qs

from fastapi.testclient import TestClient

from backend import trading_service
from backend.main import app


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload
        self.ok = True

    def json(self):
        return self.payload


def test_testnet_ping_and_symbol_without_credentials(monkeypatch):
    captured = []

    def fake_get(url, params=None, headers=None, timeout=None):
        captured.append((url, params, headers))
        assert url.startswith("https://testnet.binance.vision/api/v3/")
        if url.endswith("/ping"):
            return FakeResponse({})
        if url.endswith("/time"):
            return FakeResponse({"serverTime": 123456789})
        if url.endswith("/exchangeInfo"):
            assert params == {"symbol": "BTCUSDT"}
            return FakeResponse({"symbols": [{
                "symbol": "BTCUSDT", "status": "TRADING",
                "baseAsset": "BTC", "quoteAsset": "USDT",
                "orderTypes": ["MARKET"], "filters": [
                    {"filterType": "LOT_SIZE", "minQty": "0.00001"},
                    {"filterType": "MARKET_LOT_SIZE", "minQty": "0.00001"},
                ]
            }]})
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(trading_service.requests, "get", fake_get)
    with TestClient(app) as client:
        assert client.get("/testnet/ping").json()["orders_enabled"] is False
        got = client.get("/testnet/symbol/BTCUSDT")
        assert got.status_code == 200
        assert got.json()["symbol"] == "BTCUSDT"
        assert client.get("/testnet/symbol/DOGEUSDT").status_code == 400
    assert captured


def test_signed_account_uses_testnet_only_and_never_exposes_secrets(monkeypatch):
    key, secret = "testnet-key-123", "testnet-secret-456"
    monkeypatch.setattr(trading_service, "_load_credentials", lambda: (key, secret))

    def fake_get(url, params=None, headers=None, timeout=None):
        assert url == "https://testnet.binance.vision/api/v3/account"
        assert headers == {"X-MBX-APIKEY": key}
        q = parse_qs(params)
        signature = q["signature"][0]
        unsigned = params.split("&signature=")[0]
        expected = hmac.new(secret.encode(), unsigned.encode(), hashlib.sha256).hexdigest()
        assert signature == expected
        return FakeResponse({
            "canTrade": True,
            "balances": [
                {"asset": "USDT", "free": "10000.000", "locked": "0.000"},
                {"asset": "ETH", "free": "0.000", "locked": "0.000"},
            ],
        })

    monkeypatch.setattr(trading_service.requests, "get", fake_get)
    with TestClient(app) as client:
        resp = client.get("/testnet/account")
        assert resp.status_code == 200
        text = resp.text
        assert key not in text and secret not in text
        result = resp.json()
        assert result["orders_enabled"] is False
        assert result["balances"] == [
            {"asset": "USDT", "free": "10000.000", "locked": "0.000"}
        ]
