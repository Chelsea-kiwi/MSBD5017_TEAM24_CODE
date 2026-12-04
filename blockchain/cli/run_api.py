"""Run the verification service with settings from ``blockchain/.env``."""

from __future__ import annotations

import os

import uvicorn

from blockchain.config.settings import load_environment


def main() -> None:
    load_environment()
    host = os.getenv("API_HOST", "127.0.0.1").strip() or "127.0.0.1"
    port_raw = os.getenv("API_PORT", "8000").strip() or "8000"
    try:
        port = int(port_raw)
    except ValueError as exc:
        raise SystemExit(f"API_PORT must be an integer, got {port_raw!r}") from exc

    uvicorn.run(
        "blockchain.services.verification_service:app",
        host=host,
        port=port,
        reload=False,
    )


if __name__ == "__main__":
    main()
