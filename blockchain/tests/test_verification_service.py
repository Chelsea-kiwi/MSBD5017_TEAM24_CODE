"""Tests for the FastAPI verification service using a fake chain reader."""

from __future__ import annotations

from fastapi.testclient import TestClient

from blockchain.services.blockchain_client import BlockchainClientError, OnChainRecord
from blockchain.schemas.backtest_schema import split_report
from blockchain.services.hash_generator import compute_public_hash
from blockchain.services.verification_service import create_app, verify_report

RUN_ID = "run-20261112T101500Z-a1b2c3d4"
COMMITMENT = "cd" * 32


class _FakeClient:
    def __init__(self, record: OnChainRecord | None):
        self._record = record

    def get_record(self, run_id: str) -> OnChainRecord | None:
        return self._record


class _FailingClient:
    def get_record(self, run_id: str) -> OnChainRecord | None:
        raise BlockchainClientError("node unavailable")


def _record(result_hash: str) -> OnChainRecord:
    return OnChainRecord(
        run_id=RUN_ID,
        result_hash=result_hash,
        strategy_commitment=COMMITMENT,
        submitter="0x" + "22" * 20,
        block_timestamp=1_700_000_000,
    )


def _client(record: OnChainRecord | None) -> TestClient:
    return TestClient(create_app(client=_FakeClient(record)))


def _public(report_dict: dict) -> dict:
    return split_report(report_dict)[0]


def test_verified_report(report_dict):
    public_report = _public(report_dict)
    digest = compute_public_hash(report_dict)
    response = _client(_record(digest)).post(
        "/verify", json={"run_id": RUN_ID, "public_report": public_report}
    )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "VERIFIED"
    assert body["computed_hash"] == digest
    assert body["on_chain_hash"] == digest
    assert body["record"]["result_hash"] == digest
    assert body["record"]["strategy_commitment"] == COMMITMENT
    assert body["record"]["block_time_utc"].endswith("Z")


def test_tampered_report_is_a_hash_mismatch(report_dict):
    on_chain = compute_public_hash(report_dict)
    public_report = _public(report_dict)
    tampered_public = {
        **public_report,
        "strategies": {
            **public_report["strategies"],
            "ma": {
                **public_report["strategies"]["ma"],
                "summary": {
                    **public_report["strategies"]["ma"]["summary"],
                    "ending_equity_usdt": "999999",
                },
            },
        },
    }

    response = _client(_record(on_chain)).post(
        "/verify", json={"run_id": RUN_ID, "public_report": tampered_public}
    )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "HASH_MISMATCH"
    assert body["computed_hash"] != body["on_chain_hash"]


def test_unknown_run_id_returns_record_not_found(report_dict):
    public_report = _public(report_dict)
    response = _client(None).post(
        "/verify", json={"run_id": RUN_ID, "public_report": public_report}
    )

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "RECORD_NOT_FOUND"
    assert body["on_chain_hash"] is None
    assert body["record"] is None
    assert len(body["computed_hash"]) == 64


def test_invalid_report_is_rejected():
    response = _client(None).post(
        "/verify",
        json={"run_id": RUN_ID, "public_report": {"schema_version": "1.0"}},
    )
    assert response.status_code == 422


def test_invalid_run_id_is_rejected(report_dict):
    public_report = _public(report_dict)
    response = _client(None).post(
        "/verify", json={"run_id": "bad/id", "public_report": public_report}
    )
    assert response.status_code == 422


def test_get_record_endpoint(report_dict):
    digest = compute_public_hash(report_dict)
    response = _client(_record(digest)).get(f"/records/{RUN_ID}")

    assert response.status_code == 200
    body = response.json()
    assert body["run_id"] == RUN_ID
    assert body["result_hash"] == digest
    assert body["strategy_commitment"] == COMMITMENT
    assert body["submitter"] == "0x" + "22" * 20


def test_get_record_not_found():
    response = _client(None).get(f"/records/{RUN_ID}")
    assert response.status_code == 404


def test_chain_failure_returns_503(report_dict):
    public_report = _public(report_dict)
    client = TestClient(create_app(client=_FailingClient()))
    response = client.post(
        "/verify", json={"run_id": RUN_ID, "public_report": public_report}
    )
    assert response.status_code == 503


def test_health():
    response = _client(None).get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_verify_report_direct(report_dict):
    public_report = _public(report_dict)
    digest = compute_public_hash(report_dict)
    result = verify_report(RUN_ID, public_report, _FakeClient(_record(digest)))
    assert result.status == "VERIFIED"
    assert result.computed_hash == digest
