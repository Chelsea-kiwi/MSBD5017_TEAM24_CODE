"""SQLite registry: stores run metadata, not large CSV contents."""
from __future__ import annotations

from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "c_data" / "runs.sqlite3"
REQUIRED = ("summary.csv", "daily_net_value.csv", "trade_fills.csv", "effective_config.json")


def now_utc() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connection() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=20)
    conn.row_factory = sqlite3.Row
    return conn


def _as_dict(row: sqlite3.Row | None) -> dict | None:
    if row is None:
        return None
    data = dict(row)
    data["config"] = json.loads(data.pop("config_json"))
    data["registered"] = bool(data["registered"])
    return data


def init_db() -> None:
    with closing(connection()) as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS runs (
                run_id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                finished_at TEXT,
                config_json TEXT NOT NULL,
                result_dir TEXT NOT NULL,
                error_message TEXT,
                report_path TEXT,
                report_hash TEXT,
                registered INTEGER NOT NULL DEFAULT 0,
                transaction_hash TEXT
            )
        """)
        # A's published results become a read-only, clearly labeled baseline.
        baseline = ROOT / "results"
        if all((baseline / name).is_file() for name in REQUIRED):
            config = json.loads((baseline / "effective_config.json").read_text(encoding="utf-8"))
            conn.execute("""
                INSERT OR IGNORE INTO runs
                (run_id, source, status, created_at, finished_at, config_json, result_dir)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (
                "a-baseline", "A's original results (imported)", "completed",
                now_utc(), now_utc(), json.dumps(config), "results"
            ))
        sepolia_proof = ROOT / "results" / "sepolia-proof" / "registration.json"
        if sepolia_proof.is_file() and (ROOT / "results" / "summary.csv").is_file():
            reg = json.loads(sepolia_proof.read_text(encoding="utf-8"))
            proof_run_id = reg.get("run_id")
            if proof_run_id:
                config = json.loads((ROOT / "results" / "effective_config.json").read_text(encoding="utf-8"))
                conn.execute("""
                    INSERT OR IGNORE INTO runs
                    (run_id, source, status, created_at, finished_at, config_json, result_dir,
                     report_hash, registered, transaction_hash)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                """, (
                    proof_run_id,
                    "Sepolia on-chain (60/90)",
                    "completed",
                    now_utc(),
                    now_utc(),
                    json.dumps(config),
                    "results",
                    reg.get("result_hash"),
                    reg.get("transaction_hash"),
                ))
        conn.commit()
    # Account users/sessions live on Neon (DATABASE_URL) or c_data/auth.sqlite3,
    # not in the runs registry database.
    from backend.auth_service import ensure_auth_tables
    ensure_auth_tables()


def add_run(run_id: str, config: dict, result_dir: str) -> None:
    with closing(connection()) as conn:
        conn.execute("""
            INSERT INTO runs
            (run_id, source, status, created_at, config_json, result_dir)
            VALUES (?, 'C-generated', 'queued', ?, ?, ?)
        """, (run_id, now_utc(), json.dumps(config), result_dir))
        conn.commit()


def update_run(run_id: str, **values) -> None:
    allowed = {"status", "finished_at", "error_message", "report_path",
               "report_hash", "registered", "transaction_hash"}
    if not values or set(values) - allowed:
        raise ValueError(f"Unsupported run update: {set(values) - allowed}")
    sql = ", ".join(f"{field} = ?" for field in values)
    with closing(connection()) as conn:
        conn.execute(f"UPDATE runs SET {sql} WHERE run_id = ?", [*values.values(), run_id])
        conn.commit()


def get_run(run_id: str) -> dict | None:
    with closing(connection()) as conn:
        row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
        return _as_dict(row)


def list_runs() -> list[dict]:
    with closing(connection()) as conn:
        rows = conn.execute(
            "SELECT * FROM runs ORDER BY created_at DESC, run_id DESC"
        ).fetchall()
        return [_as_dict(row) for row in rows]
