"""Use B's canonical schema and hashing code; real chain calls are opt-in."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import requests

from backend import database
from backend.backtest_service import result_directory

ROOT = Path(__file__).resolve().parents[1]
REPORTS_DIR = ROOT / "blockchain" / "reports"
B_API = os.getenv("B_VERIFY_URL", "http://127.0.0.1:8001").rstrip("/")


def canonical_report(record: dict) -> dict:
    from blockchain.schemas.backtest_schema import load_report_from_results
    return load_report_from_results(result_directory(record))


def split_report(report: dict) -> tuple[dict, dict]:
    from blockchain.schemas.backtest_schema import split_report as _split
    return _split(report)


def public_hash(report: dict) -> str:
    from blockchain.services.hash_generator import compute_public_hash
    return compute_public_hash(report)


def private_commitment(report: dict) -> str:
    from blockchain.services.hash_generator import compute_private_commitment
    return compute_private_commitment(report)


def strategy_label(report: dict) -> str:
    """A short display name derived from the strategy modes, e.g. ``ma, momentum``."""
    modes = sorted(report.get("strategies", {}).keys())
    return ", ".join(modes) if modes else "strategy"


def prepare(run_id: str, record: dict) -> dict:
    from blockchain.schemas.backtest_schema import write_report

    if record["registered"]:
        raise ValueError("Already registered: original report is frozen")
    report = canonical_report(record)
    public_report, _ = split_report(report)
    digest = public_hash(report)
    commitment = private_commitment(report)
    report_path = REPORTS_DIR / f"{run_id}.json"
    # The full report (including the private config + fills) stays on the
    # provider's machine only; it is never published to the marketplace.
    write_report(report_path, report)
    database.update_run(
        run_id, report_hash=digest,
        report_path=str(report_path),
    )
    return {"run_id": run_id, "result_hash": digest,
            "strategy_commitment": commitment,
            "report_path": str(report_path),
            "public_report": public_report,
            "status": "PREPARED_LOCALLY", "on_chain": False}


def local_check(record: dict) -> dict:
    if not record["report_hash"]:
        raise ValueError("Prepare a report first")
    current = public_hash(canonical_report(record))
    return {
        "run_id": record["run_id"],
        "status": "LOCAL_MATCH" if current == record["report_hash"] else "LOCAL_MISMATCH",
        "stored_hash": record["report_hash"],
        "current_hash": current,
        "on_chain": False,
    }


def register_on_chain(run_id: str, record: dict) -> dict:
    if os.getenv("ENABLE_CHAIN_REGISTRATION", "0") != "1":
        raise PermissionError(
            "Chain registration disabled. Set ENABLE_CHAIN_REGISTRATION=1 after B's "
            "Hardhat/testnet deployment is ready."
        )
    if record["registered"]:
        raise ValueError("This Run ID has already been registered")
    if not record["report_hash"]:
        raise ValueError("Prepare the report locally before registration")
    comparison = local_check(record)
    if comparison["status"] != "LOCAL_MATCH":
        raise ValueError("Backtest files changed since preparing the report")

    process = subprocess.run(
        [sys.executable, "-m", "blockchain.cli.register_results",
         "--results-dir", str(result_directory(record)),
         "--run-id", run_id,
         "--report-out", str(REPORTS_DIR)],
        cwd=ROOT, capture_output=True, text=True, timeout=120, check=False,
    )
    if process.returncode != 0:
        raise RuntimeError((process.stderr or process.stdout or "Registration failed")[-1400:])
    metadata = json.loads(process.stdout)
    if not metadata.get("registered"):
        raise RuntimeError("B's registration command did not confirm on-chain success")
    database.update_run(
        run_id, report_hash=metadata["result_hash"],
        report_path=str(REPORTS_DIR / f"{run_id}.json"),
        registered=1, transaction_hash=metadata.get("transaction_hash"),
    )

    # Publish the public half to the shared marketplace so seekers on other
    # machines can browse and verify it. The private config/fills never leave
    # this machine.
    from backend import marketplace
    report = canonical_report(record)
    public_report, _ = split_report(report)
    marketplace.publish_listing(
        run_id=run_id,
        provider=metadata.get("submitter") or "provider",
        strategy_name=strategy_label(report),
        public_report=public_report,
        result_hash=metadata["result_hash"],
        strategy_commitment=metadata["strategy_commitment"],
        transaction_hash=metadata.get("transaction_hash"),
    )

    return metadata


def verify_public_report(run_id: str, public_report: dict) -> dict:
    """Ask B's verification service to check a public report half on chain."""
    payload = {"run_id": run_id, "public_report": public_report}
    try:
        response = requests.post(f"{B_API}/verify", json=payload, timeout=20)
        response.raise_for_status()
        return response.json()
    except requests.RequestException as exc:
        raise ConnectionError(
            "B verification service is unavailable or not deployed. "
            f"Start it on port 8001 and check B's blockchain setup. Detail: {exc}"
        ) from exc


def verify_on_chain(record: dict) -> dict:
    # Load CURRENT A result files, not the stored canonical JSON, so a changed
    # result actually causes HASH_MISMATCH. Only the public half is sent.
    report = canonical_report(record)
    public_report, _ = split_report(report)
    return verify_public_report(record["run_id"], public_report)
