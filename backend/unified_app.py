"""5017 Stage 4: One FastAPI app for the existing C + Binance Stage 2 APIs.

This is a tiny composition entrypoint, NOT a replacement for backend/main.py.
It preserves the original lifespan, backtest worker, blockchain endpoints,
database file paths, and Stage 2 SQLite order history.

Run with:
  ENABLE_BINANCE_TESTNET_ORDER_SUBMISSION=0 \\
  python -m uvicorn backend.unified_app:app --host 127.0.0.1 --port 8010
"""
from backend.main import app  # Original FastAPI app, including its lifespan
from backend.testnet_stage2 import router as stage2_router
from backend.testnet_stage2 import TESTNET_BASE

# Fail closed if the trading backend has been changed to a non-testnet host.
if TESTNET_BASE != "https://testnet.binance.vision":
    raise RuntimeError("Unsafe Binance host: only Spot Testnet is allowed")

# Keep the original app. Stage 2's APIRouter already has prefix=/stage2.
# FastAPI combines these routes with /runs, /testnet and /blockchain endpoints.
if not getattr(app.state, "_stage4_stage2_router_installed", False):
    app.include_router(stage2_router)
    app.state._stage4_stage2_router_installed = True
