"""Call A's existing CLI without modifying strategy/engine.py."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import secrets
import subprocess
import sys
import threading

from backend import database

ROOT = Path(__file__).resolve().parents[1]
RUNS_DIR = ROOT / "runs"
_LOCK = threading.Lock()
OUTPUT_FILES = ("summary.csv", "daily_net_value.csv", "trade_fills.csv", "effective_config.json")


def make_run_id() -> str:
    return f"run-{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}-{secrets.token_hex(4)}"


def result_directory(record: dict) -> Path:
    """Resolve only paths assigned by our database, never arbitrary web input."""
    result_dir = (ROOT / record["result_dir"]).resolve()
    if not result_dir.is_relative_to(ROOT.resolve()):
        raise ValueError("Result directory is outside the project")
    return result_dir


def create_experiment(overrides: dict) -> dict:
    from strategy.run import load_config  # Import A's own configuration validator.

    defaults = json.loads((ROOT / "strategy" / "config.json").read_text(encoding="utf-8"))
    unknown = set(overrides) - set(defaults)
    if unknown:
        raise ValueError(f"Unsupported config fields: {sorted(unknown)}")
    config = {**defaults, **overrides}
    config["data_dir"] = "data"  # Never accept arbitrary paths from a web request.
    run_id = make_run_id()
    run_dir = RUNS_DIR / run_id
    run_dir.mkdir(parents=True, exist_ok=False)
    config_path = run_dir / "request_config.json"
    config_path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")

    try:
        load_config(config_path, None)
    except (ValueError, OSError) as exc:
        config_path.unlink(missing_ok=True)
        run_dir.rmdir()
        raise ValueError(f"Invalid backtest configuration: {exc}") from exc

    database.add_run(run_id, config, str(run_dir.relative_to(ROOT)))
    return database.get_run(run_id)


def run_experiment(run_id: str) -> None:
    """Simple local job runner. At most one Backtrader job runs at a time."""
    record = database.get_run(run_id)
    if record is None:
        return
    run_dir = result_directory(record)
    with _LOCK:
        database.update_run(run_id, status="running")
        try:
            result = subprocess.run(
                [sys.executable, "-m", "strategy.run",
                 "--config", str(run_dir / "request_config.json"),
                 "--output-dir", str(run_dir)],
                cwd=ROOT, capture_output=True, text=True, timeout=180, check=False,
            )
            if result.returncode != 0:
                raise RuntimeError((result.stderr or result.stdout or "Unknown error")[-1600:])
            missing = [name for name in OUTPUT_FILES if not (run_dir / name).is_file()]
            if missing:
                raise RuntimeError(f"Backtest did not create: {missing}")
            database.update_run(run_id, status="completed", finished_at=database.now_utc())
        except (OSError, subprocess.TimeoutExpired, RuntimeError) as exc:
            database.update_run(
                run_id, status="failed", finished_at=database.now_utc(),
                error_message=str(exc)[:1600],
            )


def read_results(record: dict, kind: str) -> list[dict] | dict:
    import csv

    files = {
        "summary": "summary.csv",
        "equity": "daily_net_value.csv",
        "trades": "trade_fills.csv",
        "config": "effective_config.json",
    }
    if kind not in files:
        raise ValueError("Unsupported result kind")
    path = result_directory(record) / files[kind]
    if kind == "config":
        return json.loads(path.read_text(encoding="utf-8"))
    with path.open("r", newline="", encoding="utf-8-sig") as handle:
        return list(csv.DictReader(handle))
