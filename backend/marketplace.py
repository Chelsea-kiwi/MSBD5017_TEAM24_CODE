"""Marketplace data layer: shared public strategy listings.

A provider publishes the *public* half of a backtest report (summary + daily
equity curve) so seekers on other machines can browse and verify it. The
strategy config and trade fills are never stored here — only their hash
(``strategy_commitment``) is recorded.

Listings live in Neon Postgres when ``DATABASE_URL`` is set (so providers and
seekers on different devices see the same directory); otherwise a local SQLite
file is used for development.
"""

from __future__ import annotations

from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3
from typing import Any, Iterator, Sequence

from backend.database import now_utc
from backend.db_config import ROOT, auth_backend, database_url

MARKETPLACE_SQLITE_PATH = ROOT / "c_data" / "marketplace.sqlite3"

_LISTING_FIELDS = (
    "run_id",
    "provider",
    "strategy_name",
    "description",
    "public_report",
    "result_hash",
    "strategy_commitment",
    "registered",
    "transaction_hash",
    "created_at",
)


class MarketplaceError(RuntimeError):
    """Raised for marketplace storage/validation failures."""


class _Conn:
    """Thin adapter so callers can use ``?`` placeholders on both backends."""

    def __init__(self, backend: str, raw: Any):
        self.backend = backend
        self.raw = raw

    def _sql(self, sql: str) -> str:
        return sql.replace("?", "%s") if self.backend == "neon" else sql

    def execute(self, sql: str, params: Sequence[Any] = ()) -> Any:
        return self.raw.execute(self._sql(sql), params)

    def fetchone(self, sql: str, params: Sequence[Any] = ()) -> dict | None:
        cursor = self.execute(sql, params)
        row = cursor.fetchone()
        if row is None:
            return None
        if self.backend == "neon":
            columns = [col.name for col in cursor.description]
            return dict(zip(columns, row))
        return dict(row)

    def fetchall(self, sql: str, params: Sequence[Any] = ()) -> list[dict]:
        cursor = self.execute(sql, params)
        rows = cursor.fetchall()
        if self.backend == "neon":
            columns = [col.name for col in cursor.description]
            return [dict(zip(columns, row)) for row in rows]
        return [dict(row) for row in rows]

    def commit(self) -> None:
        self.raw.commit()

    def close(self) -> None:
        self.raw.close()


def marketplace_backend() -> str:
    return auth_backend()


@contextmanager
def marketplace_connection() -> Iterator[_Conn]:
    backend = marketplace_backend()
    if backend == "neon":
        try:
            import psycopg
        except ImportError as exc:
            raise MarketplaceError(
                "psycopg is required for Neon. Install: pip install 'psycopg[binary]'"
            ) from exc
        url = database_url()
        assert url is not None
        raw: Any = psycopg.connect(url)
    else:
        MARKETPLACE_SQLITE_PATH.parent.mkdir(parents=True, exist_ok=True)
        raw = sqlite3.connect(MARKETPLACE_SQLITE_PATH, timeout=20)
        raw.row_factory = sqlite3.Row
    conn = _Conn(backend, raw)
    try:
        yield conn
        conn.commit()
    except Exception:
        raw.rollback()
        raise
    finally:
        conn.close()


def ensure_marketplace_tables() -> None:
    with marketplace_connection() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS strategy_listings (
                run_id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                strategy_name TEXT NOT NULL,
                description TEXT,
                public_report TEXT NOT NULL,
                result_hash TEXT NOT NULL,
                strategy_commitment TEXT NOT NULL,
                registered INTEGER NOT NULL DEFAULT 0,
                transaction_hash TEXT,
                created_at TEXT NOT NULL
            )
        """)


def _row_to_listing(row: dict) -> dict:
    public_report = row.get("public_report")
    if isinstance(public_report, str):
        public_report = json.loads(public_report)
    return {
        "run_id": row["run_id"],
        "provider": row["provider"],
        "strategy_name": row["strategy_name"],
        "description": row.get("description"),
        "public_report": public_report,
        "result_hash": row["result_hash"],
        "strategy_commitment": row["strategy_commitment"],
        "registered": bool(row["registered"]),
        "transaction_hash": row.get("transaction_hash"),
        "created_at": row["created_at"],
    }


def publish_listing(
    *,
    run_id: str,
    provider: str,
    strategy_name: str,
    public_report: dict[str, Any],
    result_hash: str,
    strategy_commitment: str,
    description: str | None = None,
    transaction_hash: str | None = None,
) -> dict:
    """Publish (or update) a public listing. ``public_report`` must not contain
    the strategy config or trade fills."""

    ensure_marketplace_tables()
    if not run_id or not provider or not strategy_name:
        raise MarketplaceError("run_id, provider and strategy_name are required")
    if "config" in public_report:
        raise MarketplaceError("public_report must not contain the strategy config")
    if not result_hash or not strategy_commitment:
        raise MarketplaceError("result_hash and strategy_commitment are required")

    report_json = json.dumps(public_report, sort_keys=True, ensure_ascii=False)
    stamp = now_utc()
    with marketplace_connection() as conn:
        conn.execute(
            """
            INSERT INTO strategy_listings
            (run_id, provider, strategy_name, description, public_report,
             result_hash, strategy_commitment, registered, transaction_hash, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
            ON CONFLICT (run_id) DO UPDATE SET
                provider = excluded.provider,
                strategy_name = excluded.strategy_name,
                description = excluded.description,
                public_report = excluded.public_report,
                result_hash = excluded.result_hash,
                strategy_commitment = excluded.strategy_commitment,
                registered = 1,
                transaction_hash = excluded.transaction_hash
            """,
            (
                run_id, provider, strategy_name, description, report_json,
                result_hash, strategy_commitment, transaction_hash, stamp,
            ),
        )
    return get_listing(run_id) or {}


def get_listing(run_id: str) -> dict | None:
    ensure_marketplace_tables()
    with marketplace_connection() as conn:
        row = conn.fetchone(
            "SELECT * FROM strategy_listings WHERE run_id = ?", (run_id,)
        )
        return _row_to_listing(row) if row is not None else None


def list_listings() -> list[dict]:
    ensure_marketplace_tables()
    with marketplace_connection() as conn:
        rows = conn.fetchall(
            "SELECT * FROM strategy_listings ORDER BY created_at DESC, run_id DESC"
        )
        return [_row_to_listing(row) for row in rows]
