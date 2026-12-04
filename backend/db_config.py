"""Auth storage config: Neon Postgres when DATABASE_URL is set, else local SQLite."""
from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
AUTH_SQLITE_PATH = ROOT / "c_data" / "auth.sqlite3"

# Load project-root .env once (does not override already-exported env vars).
load_dotenv(ROOT / ".env", override=False)


def database_url() -> str | None:
    value = (os.getenv("DATABASE_URL") or "").strip()
    return value or None


def auth_backend() -> str:
    """Return 'neon' when DATABASE_URL is configured, otherwise 'sqlite'."""
    return "neon" if database_url() else "sqlite"
