"""Offline tests: fake Binance API, never connect to the internet."""
import os
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from backend import testnet_stage2 as stage2


class FakeResponse:
    def __init__(self, payload, status_code=200):
        self.payload = payload
        self.status_code = status_code

    def json(self):
        return self.payload


class TestStage2(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.old_db = stage2.DB_PATH
        stage2.DB_PATH = Path(self.temp.name) / "test.sqlite3"
        self.calls = []
        self.env = patch.dict(
            os.environ,
            {
                "BINANCE_TESTNET_API_KEY": "fake_testnet_key",
                "BINANCE_TESTNET_API_SECRET": "fake_testnet_secret",
                "ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION": "0",
            },
        )
        self.env.start()
        self.http = patch.object(stage2.requests, "request", side_effect=self.fake_request)
        self.http.start()

    def tearDown(self):
        self.http.stop()
        self.env.stop()
        stage2.DB_PATH = self.old_db
        self.temp.cleanup()

    def fake_request(self, method, url, **kwargs):
        assert url.startswith("https://testnet.binance.vision/api/")
        self.calls.append((method, url))
        if url.endswith("/exchangeInfo"):
            return FakeResponse({
                "symbols": [{
                    "symbol": "BTCUSDT",
                    "status": "TRADING",
                    "quoteAsset": "USDT",
                    "orderTypes": ["LIMIT", "MARKET"],
                    "quoteOrderQtyMarketAllowed": True,
                    "filters": [{"filterType": "NOTIONAL", "minNotional": "5",
                                 "applyMinToMarket": True}],
                }]
            })
        if url.endswith("/account"):
            return FakeResponse({
                "canTrade": True, "balances": [{"asset": "USDT", "free": "10000"}]
            })
        if url.endswith("/order/test"):
            assert method == "POST"
            assert "X-MBX-APIKEY" in kwargs["headers"]
            assert "signature=" in kwargs["data"]
            return FakeResponse({})
        if url.endswith("/order") and method == "POST":
            assert "quoteOrderQty=10.00" in kwargs["data"]
            return FakeResponse({
                "symbol": "BTCUSDT", "orderId": 4567,
                "clientOrderId": "mock-client-id", "status": "FILLED",
                "executedQty": "0.0001", "cummulativeQuoteQty": "10.00",
            })
        if url.endswith("/order") and method == "GET":
            return FakeResponse({
                "symbol": "BTCUSDT", "orderId": 4567, "status": "FILLED",
                "executedQty": "0.0001", "cummulativeQuoteQty": "10.00",
            })
        raise AssertionError("Unexpected HTTP request")

    def test_fastapi_routes_are_registered(self):
        paths = list(stage2.app.openapi()["paths"])
        self.assertIn("/stage2/preview", paths)
        self.assertIn("/stage2/confirm", paths)
        self.assertIn("/stage2/orders", paths)

    def test_preview_cannot_place_an_order(self):
        result = stage2.preview(
            stage2.PreviewBody(symbol="BTCUSDT", quote_usdt=Decimal("10.00"))
        )
        self.assertEqual(result["status"], "PREPARED")
        self.assertEqual(result["quote_usdt"], "10.00")
        self.assertTrue(any(url.endswith("/order/test") for _, url in self.calls))
        self.assertFalse(any(
            method == "POST" and url.endswith("/order") for method, url in self.calls
        ))

    def test_submission_disabled_by_default(self):
        item = stage2.preview(stage2.PreviewBody())
        with self.assertRaises(HTTPException) as cm:
            stage2.confirm(stage2.ConfirmBody(
                intent_id=item["intent_id"], confirmation=stage2.CONFIRMATION
            ))
        self.assertEqual(cm.exception.status_code, 403)
        self.assertFalse(any(
            method == "POST" and url.endswith("/order") for method, url in self.calls
        ))

    def test_confirm_once_and_refresh(self):
        item = stage2.preview(stage2.PreviewBody(run_id="run-ABC_123"))
        with patch.dict(os.environ, {"ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION": "1"}):
            done = stage2.confirm(stage2.ConfirmBody(
                intent_id=item["intent_id"], confirmation=stage2.CONFIRMATION
            ))
            self.assertEqual(done["status"], "FILLED")
            self.assertEqual(done["exchange_order_id"], "4567")
            with self.assertRaises(HTTPException) as cm:
                stage2.confirm(stage2.ConfirmBody(
                    intent_id=item["intent_id"], confirmation=stage2.CONFIRMATION
                ))
            self.assertEqual(cm.exception.status_code, 409)
            refreshed = stage2.refresh(item["intent_id"])
            self.assertEqual(refreshed["status"], "FILLED")
        placed = [
            u for m, u in self.calls if m == "POST" and u.endswith("/order")
        ]
        self.assertEqual(len(placed), 1)
        records = stage2.orders()
        self.assertEqual(records[0]["run_id"], "run-ABC_123")

    def test_reject_large_amount_before_any_network(self):
        with self.assertRaises(HTTPException) as cm:
            stage2.preview(stage2.PreviewBody(quote_usdt=Decimal("21")))
        self.assertEqual(cm.exception.status_code, 400)
        self.assertEqual(self.calls, [])

    def test_wrong_confirmation_never_places_order(self):
        item = stage2.preview(stage2.PreviewBody())
        with patch.dict(os.environ, {"ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION": "1"}):
            with self.assertRaises(HTTPException) as cm:
                stage2.confirm(stage2.ConfirmBody(
                    intent_id=item["intent_id"], confirmation="YES"
                ))
            self.assertEqual(cm.exception.status_code, 400)
        self.assertEqual(stage2.orders()[0]["status"], "PREPARED")


if __name__ == "__main__":
    unittest.main()
