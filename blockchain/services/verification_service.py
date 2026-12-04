"""FastAPI service for verifying backtest reports against on-chain records.

The service never receives private keys and never writes to the chain. It
recomputes the report fingerprint with the same canonicalization rules used by
the registration CLI, reads the stored fingerprint by Run ID, and returns one
of the three statuses defined in the specification.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from enum import Enum
import hmac
from typing import Any, Callable, Protocol

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from blockchain.config.settings import Settings
from blockchain.schemas.backtest_schema import (
    ReportValidationError,
    canonicalize_public_report,
    validate_run_id,
)
from blockchain.services.blockchain_client import (
    BlockchainClient,
    BlockchainClientError,
    OnChainRecord,
)
from blockchain.services.hash_generator import (
    canonical_json_bytes,
    normalize_result_hash,
    sha256_hex,
)


class VerificationStatus(str, Enum):
    VERIFIED = "VERIFIED"
    HASH_MISMATCH = "HASH_MISMATCH"
    RECORD_NOT_FOUND = "RECORD_NOT_FOUND"


class RecordReader(Protocol):
    def get_record(self, run_id: str) -> OnChainRecord | None: ...


@dataclass(frozen=True)
class VerificationResult:
    status: VerificationStatus
    run_id: str
    computed_hash: str
    on_chain_hash: str | None
    record: OnChainRecord | None


def compute_public_report_hash(public_report: dict[str, Any]) -> str:
    """Hash a *public* report half exactly as the provider committed it."""

    canonical = canonicalize_public_report(public_report)
    return sha256_hex(canonical_json_bytes(canonical))


def verify_report(
    run_id: str,
    public_report: dict[str, Any],
    client: RecordReader,
) -> VerificationResult:
    """Recompute the public-report hash and compare it with the chain.

    Only the public half (summary + daily equity) is required, so a seeker can
    verify a listing without ever receiving the provider's strategy config or
    trade fills.
    """

    run_id = validate_run_id(run_id)
    computed_hash = compute_public_report_hash(public_report)
    record = client.get_record(run_id)

    if record is None:
        return VerificationResult(
            status=VerificationStatus.RECORD_NOT_FOUND,
            run_id=run_id,
            computed_hash=computed_hash,
            on_chain_hash=None,
            record=None,
        )

    on_chain_hash = normalize_result_hash(record.result_hash)
    status = (
        VerificationStatus.VERIFIED
        if hmac.compare_digest(computed_hash, on_chain_hash)
        else VerificationStatus.HASH_MISMATCH
    )
    return VerificationResult(
        status=status,
        run_id=run_id,
        computed_hash=computed_hash,
        on_chain_hash=on_chain_hash,
        record=record,
    )


class VerifyRequest(BaseModel):
    run_id: str = Field(min_length=1, max_length=128)
    public_report: dict[str, Any]


class RecordResponse(BaseModel):
    run_id: str
    result_hash: str
    strategy_commitment: str
    submitter: str
    block_timestamp: int
    block_time_utc: str
    block_number: int | None = None
    transaction_hash: str | None = None


class VerifyResponse(BaseModel):
    status: VerificationStatus
    run_id: str
    computed_hash: str
    on_chain_hash: str | None
    record: RecordResponse | None


def _record_response(record: OnChainRecord) -> RecordResponse:
    block_time = datetime.fromtimestamp(record.block_timestamp, tz=timezone.utc)
    return RecordResponse(
        run_id=record.run_id,
        result_hash=record.result_hash,
        strategy_commitment=record.strategy_commitment,
        submitter=record.submitter,
        block_timestamp=record.block_timestamp,
        block_time_utc=block_time.isoformat().replace("+00:00", "Z"),
        block_number=record.block_number,
        transaction_hash=record.transaction_hash,
    )


def _default_client() -> BlockchainClient:
    return BlockchainClient(Settings.from_env())


def create_app(
    *,
    client: RecordReader | None = None,
    client_factory: Callable[[], RecordReader] | None = None,
) -> FastAPI:
    """Build a FastAPI application.

    ``client`` is used directly by tests. In production the client is created
    lazily on the first request, so importing the module does not require a
    running node or a deployment file.
    """

    app = FastAPI(
        title="Backtest Verification Service",
        version="1.0.0",
        description=(
            "Recompute a backtest report's SHA-256 fingerprint and compare it "
            "with the record stored in the BacktestRegistry contract."
        ),
    )
    app.state.client = client
    app.state.client_factory = client_factory or _default_client

    def get_client() -> RecordReader:
        if app.state.client is None:
            try:
                app.state.client = app.state.client_factory()
            except (BlockchainClientError, ValueError, OSError) as exc:
                raise HTTPException(
                    status_code=503,
                    detail=f"Blockchain client unavailable: {exc}",
                ) from exc
        return app.state.client

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/records/{run_id}", response_model=RecordResponse)
    def get_record(run_id: str) -> RecordResponse:
        try:
            validated = validate_run_id(run_id)
            record = get_client().get_record(validated)
        except ReportValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except BlockchainClientError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        if record is None:
            raise HTTPException(
                status_code=404,
                detail=f"No on-chain record for run_id {validated!r}",
            )
        return _record_response(record)

    @app.post("/verify", response_model=VerifyResponse)
    def verify(request: VerifyRequest) -> VerifyResponse:
        try:
            result = verify_report(request.run_id, request.public_report, get_client())
        except ReportValidationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except BlockchainClientError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        return VerifyResponse(
            status=result.status,
            run_id=result.run_id,
            computed_hash=result.computed_hash,
            on_chain_hash=result.on_chain_hash,
            record=_record_response(result.record) if result.record else None,
        )

    return app


app = create_app()
