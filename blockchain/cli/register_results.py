"""Hash a Backtesting results directory and register it on chain.

Examples (run from the repository root):

    python3 -m blockchain.cli.register_results --results-dir results --dry-run
    python3 -m blockchain.cli.register_results --results-dir results

The complete report is written to ``blockchain/reports/<run_id>.json`` and a
small metadata sidecar is written next to it. Only the SHA-256 digest and Run
ID go on chain.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import secrets
import sys

from blockchain.config.settings import BLOCKCHAIN_DIR, REPO_ROOT, Settings
from blockchain.schemas.backtest_schema import (
    ReportValidationError,
    load_report_from_results,
    validate_run_id,
    write_report,
)
from blockchain.services.blockchain_client import BlockchainClient, BlockchainClientError
from blockchain.services.hash_generator import (
    compute_private_commitment,
    compute_public_hash,
)


def generate_run_id(now: datetime | None = None) -> str:
    """Return a sortable, unique Run ID such as ``run-20261112T101500Z-a1b2c3d4``."""

    now = now or datetime.now(timezone.utc)
    return f"run-{now.strftime('%Y%m%dT%H%M%SZ')}-{secrets.token_hex(4)}"


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--results-dir",
        type=Path,
        default=REPO_ROOT / "results",
        help="Backtesting output directory (default: <repo>/results)",
    )
    parser.add_argument(
        "--run-id",
        help="explicit Run ID; by default a timestamped ID is generated",
    )
    parser.add_argument(
        "--report-out",
        type=Path,
        default=BLOCKCHAIN_DIR / "reports",
        help="directory for the canonical report and metadata (default: <repo>/blockchain/reports)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="only canonicalize, hash and write the report; do not contact the chain",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)

    try:
        report = load_report_from_results(args.results_dir)
        result_hash = compute_public_hash(report)
        strategy_commitment = compute_private_commitment(report)
        run_id = validate_run_id(args.run_id or generate_run_id())

        report_path = args.report_out / f"{run_id}.json"
        write_report(report_path, report)

        metadata: dict[str, object] = {
            "run_id": run_id,
            "result_hash": result_hash,
            "strategy_commitment": strategy_commitment,
            "report_file": str(report_path.resolve()),
            "registered": False,
            "network": None,
            "contract_address": None,
            "transaction_hash": None,
            "block_number": None,
            "submitter": None,
            "block_timestamp": None,
        }

        if not args.dry_run:
            client = BlockchainClient(Settings.from_env())
            registration = client.register_backtest(
                run_id, result_hash, strategy_commitment
            )
            metadata.update(
                {
                    "registered": True,
                    "network": client.settings.network,
                    "contract_address": client.contract_address,
                    "transaction_hash": registration.transaction_hash,
                    "block_number": registration.block_number,
                    "submitter": registration.submitter,
                    "block_timestamp": registration.block_timestamp,
                }
            )

        metadata_path = args.report_out / f"{run_id}.meta.json"
        metadata_path.write_text(
            json.dumps(metadata, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        print(json.dumps(metadata, indent=2, sort_keys=True))
        return 0
    except (ReportValidationError, OSError, ValueError, BlockchainClientError) as exc:
        print(f"Registration failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
