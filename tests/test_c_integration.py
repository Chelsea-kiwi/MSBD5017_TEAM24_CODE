"""Integration tests against A and B's real uploaded files (no blockchain node needed)."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time

from fastapi.testclient import TestClient
import pytest

from backend import auth_service, backtest_service, blockchain_service, database
from backend.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("ENABLE_CHAIN_REGISTRATION", raising=False)
    monkeypatch.setattr(auth_service, "AUTH_SQLITE_PATH", tmp_path / "auth.sqlite3")
    monkeypatch.setattr(blockchain_service, "REPORTS_DIR", tmp_path / "reports")
    monkeypatch.setattr(database, "DB_PATH", tmp_path / "runs.sqlite3")
    with TemporaryDirectory(dir=backtest_service.ROOT) as runs_dir:
        monkeypatch.setattr(backtest_service, "RUNS_DIR", Path(runs_dir))
        with TestClient(app) as test_client:
            yield test_client


def test_baseline_results(client):
    assert client.get("/health").json()["status"] == "ok"
    runs = client.get("/runs").json()
    assert any(r["run_id"] == "a-baseline" for r in runs)
    assert len(client.get("/runs/a-baseline/results/summary").json()) == 5
    assert len(client.get("/runs/a-baseline/results/equity").json()) == 920
    assert len(client.get("/runs/a-baseline/results/trades").json()) == 152


def test_hash_uses_b_existing_code(client):
    response = client.post("/runs/a-baseline/blockchain/prepare")
    assert response.status_code == 200, response.text
    digest = response.json()["result_hash"]
    assert len(digest) == 64
    assert response.json()["on_chain"] is False
    checked = client.get("/runs/a-baseline/blockchain/local-check")
    assert checked.json()["status"] == "LOCAL_MATCH"
    register = client.post("/runs/a-baseline/blockchain/register", json={"confirm": True})
    assert register.status_code == 403  # Off by default, no live chain transaction.


def test_new_run_validation(client):
    bad = client.post("/runs", json={"ma_short": 30, "ma_long": 10})
    assert bad.status_code == 422
    assert client.post("/runs", json={"mode": "unknown"}).status_code == 422


@pytest.mark.parametrize("mode", ["ma", "rolling_volatility_60_90_v1", "rsi14_mean_reversion_v1"])
def test_new_run_produces_locally_verifiable_report(client, mode):
    result = client.post("/runs", json={"mode": mode})
    assert result.status_code == 202, result.text
    run_id = result.json()["run_id"]
    # /runs responds with HTTP 202. Poll until the background job finishes.
    deadline = time.monotonic() + 60
    while True:
        record = client.get(f"/runs/{run_id}").json()
        if record["status"] in {"completed", "failed"}:
            break
        assert time.monotonic() < deadline, f"Backtest timed out: {record['status']}"
        time.sleep(0.1)
    assert record["status"] == "completed", record.get("error_message")
    summaries = client.get(f"/runs/{run_id}/results/summary").json()
    assert len(summaries) == 1 and summaries[0]["mode"] == mode
    prepared = client.post(f"/runs/{run_id}/blockchain/prepare")
    assert prepared.status_code == 200, prepared.text
    report = prepared.json()
    assert report["status"] == "PREPARED_LOCALLY"
    assert len(report["result_hash"]) == 64
    public = report["public_report"]
    assert set(public) == {"schema_version", "strategies"}
    assert set(public["strategies"]) == {mode}
    public_strategy = public["strategies"][mode]
    assert set(public_strategy) == {"summary", "daily_net_value"}
    assert len(public_strategy["daily_net_value"]) == 184
    full = json.loads(Path(report["report_path"]).read_text(encoding="utf-8"))
    assert full["config"]["mode"] == mode
    assert "trade_fills" in full["strategies"][mode]
    assert client.get(f"/runs/{run_id}/blockchain/local-check").json()["status"] == "LOCAL_MATCH"
