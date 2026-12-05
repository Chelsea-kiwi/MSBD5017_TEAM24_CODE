"""Tests for canonicalization and SHA-256 generation."""

from __future__ import annotations

import copy
import hashlib
from pathlib import Path

import pytest

from blockchain.schemas.backtest_schema import (
    ReportValidationError,
    canonicalize_report,
    load_report_file,
    load_report_from_results,
    write_report,
)
from blockchain.services.hash_generator import (
    compute_report_hash,
    normalize_result_hash,
    result_hash_to_bytes32,
    sha256_file,
)


def _set(report: dict, path: tuple[str, ...], value) -> dict:
    updated = copy.deepcopy(report)
    cursor = updated
    for key in path[:-1]:
        cursor = cursor[key]
    cursor[path[-1]] = value
    return updated


def test_hash_is_64_lowercase_hex(report_dict):
    digest = compute_report_hash(report_dict)
    assert len(digest) == 64
    assert digest == digest.lower()
    int(digest, 16)


def test_canonicalization_is_idempotent(report_dict):
    once = canonicalize_report(report_dict)
    twice = canonicalize_report(once)
    assert once == twice


def test_key_order_does_not_change_hash(report_dict):
    reordered = {key: report_dict[key] for key in reversed(list(report_dict))}
    reordered["config"] = {
        key: reordered["config"][key] for key in reversed(list(reordered["config"]))
    }
    reordered["strategies"] = {
        key: reordered["strategies"][key]
        for key in sorted(reordered["strategies"], reverse=True)
    }
    assert compute_report_hash(reordered) == compute_report_hash(report_dict)


def test_numeric_formatting_is_normalized(report_dict):
    trailing_zeros = _set(
        report_dict, ("strategies", "ma", "summary", "initial_cash_usdt"), "10000.00"
    )
    scientific = _set(
        report_dict, ("strategies", "ma", "daily_net_value", 0, "cash_usdt"), "5e3"
    )
    assert compute_report_hash(trailing_zeros) == compute_report_hash(report_dict)
    assert compute_report_hash(scientific) == compute_report_hash(report_dict)


def test_changing_a_value_changes_hash(report_dict):
    changed = _set(
        report_dict, ("strategies", "ma", "summary", "ending_equity_usdt"), "10010.6"
    )
    assert compute_report_hash(changed) != compute_report_hash(report_dict)


def test_reordering_detail_rows_changes_hash(report_dict):
    daily = report_dict["strategies"]["ma"]["daily_net_value"]
    changed = _set(
        report_dict,
        ("strategies", "ma", "daily_net_value"),
        list(reversed(daily)),
    )
    assert compute_report_hash(changed) != compute_report_hash(report_dict)


def test_unknown_top_level_field_is_rejected(report_dict):
    report = copy.deepcopy(report_dict)
    report["run_id"] = "run-should-not-be-hashed"
    with pytest.raises(ReportValidationError, match="unknown field"):
        compute_report_hash(report)


def test_missing_summary_field_is_rejected(report_dict):
    report = copy.deepcopy(report_dict)
    del report["strategies"]["ma"]["summary"]["fill_count"]
    with pytest.raises(ReportValidationError, match="missing field"):
        compute_report_hash(report)


def test_unknown_mode_in_detail_file_is_rejected(results_dir):
    path = results_dir / "daily_net_value.csv"
    with path.open("a", encoding="utf-8") as handle:
        handle.write("ghost,2026-05-01,10000,0,10000\n")
    with pytest.raises(ReportValidationError, match="not in summary"):
        load_report_from_results(results_dir)


def test_non_finite_number_is_rejected(report_dict):
    report = copy.deepcopy(report_dict)
    report["config"]["initial_cash"] = float("nan")
    with pytest.raises(ReportValidationError, match="finite"):
        compute_report_hash(report)


def test_report_round_trip_through_file(report_dict, tmp_path: Path):
    path = write_report(tmp_path / "report.json", report_dict)
    reloaded = load_report_file(path)
    assert reloaded == report_dict
    assert compute_report_hash(reloaded) == compute_report_hash(report_dict)


def test_fingerprint_is_independent_of_run_id(report_dict):
    # Run ID is chain metadata and is deliberately not part of the report.
    with pytest.raises(ReportValidationError):
        compute_report_hash({**report_dict, "run_id": "run-abc"})


def test_normalize_result_hash_accepts_common_forms():
    bare = "ab" * 32
    assert normalize_result_hash(bare) == bare
    assert normalize_result_hash("0x" + bare.upper()) == bare
    assert normalize_result_hash(bytes.fromhex(bare)) == bare


@pytest.mark.parametrize("value", ["", "0x", "ab" * 31, "zz" * 32, 123])
def test_normalize_result_hash_rejects_invalid_values(value):
    with pytest.raises((ValueError, TypeError)):
        normalize_result_hash(value)


def test_result_hash_to_bytes32():
    raw = result_hash_to_bytes32("0x" + "cd" * 32)
    assert raw == bytes.fromhex("cd" * 32)
    assert len(raw) == 32


def test_sha256_file_matches_hashlib(tmp_path: Path):
    path = tmp_path / "data.bin"
    path.write_bytes(b"backtest-data")
    assert sha256_file(path) == hashlib.sha256(b"backtest-data").hexdigest()


def test_repository_results_can_be_loaded():
    repo_results = Path(__file__).resolve().parents[2] / "results"
    if not (repo_results / "summary.csv").is_file():
        pytest.skip("repository results directory is not present")
    report = load_report_from_results(repo_results)
    assert report["schema_version"] == "1.0"
    assert set(report["strategies"]) == {
        "ma",
        "momentum",
        "mixed",
        "buy_hold",
        "rolling_volatility_60_90_v1",
    }
    digest = compute_report_hash(report)
    assert len(digest) == 64
