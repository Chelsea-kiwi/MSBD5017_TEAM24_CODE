"""5017 Stage 4 offline route checks.

Do not start a server, contact Binance, submit orders, or write to SQLite.
Run from the project root:
    python -m unittest discover -s tests -p 'test_stage4_unified.py' -v
"""
import unittest

from backend.main import app as original_app
from backend.testnet_stage2 import TESTNET_BASE
from backend.unified_app import app as unified_app


class Stage4UnifiedTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.paths = unified_app.openapi()["paths"]

    def test_same_original_fastapi_object(self):
        self.assertIs(unified_app, original_app)

    def test_core_routes_preserved(self):
        for path in (
            "/health",
            "/config",
            "/runs",
            "/runs/{run_id}",
            "/runs/{run_id}/blockchain/prepare",
            "/runs/{run_id}/blockchain/verify",
            "/testnet/ping",
            "/testnet/account",
        ):
            with self.subTest(path=path):
                self.assertIn(path, self.paths)

    def test_stage2_routes_added(self):
        for path in (
            "/stage2/info",
            "/stage2/preview",
            "/stage2/confirm",
            "/stage2/orders",
            "/stage2/orders/{intent_id}/refresh",
        ):
            with self.subTest(path=path):
                self.assertIn(path, self.paths)

    def test_expected_http_methods(self):
        self.assertIn("post", self.paths["/stage2/preview"])
        self.assertIn("post", self.paths["/stage2/confirm"])
        self.assertIn("get", self.paths["/stage2/orders"])
        self.assertIn("post", self.paths["/stage2/orders/{intent_id}/refresh"])

    def test_testnet_host_is_fixed(self):
        self.assertEqual(TESTNET_BASE, "https://testnet.binance.vision")


if __name__ == "__main__":
    unittest.main()
