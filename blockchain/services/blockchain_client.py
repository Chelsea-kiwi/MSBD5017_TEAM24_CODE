"""Web3.py client for the ``BacktestRegistry`` smart contract.

The client loads the contract address and ABI from the deployment file written
by ``scripts/deploy.ts`` (or from explicit environment overrides), submits
registration transactions with a locally signed account, and reads records by
Run ID. Read-only access works without a private key.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Any

from web3 import Web3

try:  # web3.py 7.x
    from web3.middleware import SignAndSendRawMiddlewareBuilder
except ImportError:  # pragma: no cover - web3.py 6.x
    SignAndSendRawMiddlewareBuilder = None  # type: ignore[assignment]

try:  # web3.py 6.x
    from web3.middleware import construct_sign_and_send_raw_middleware
except ImportError:  # pragma: no cover - web3.py 7.x
    construct_sign_and_send_raw_middleware = None  # type: ignore[assignment]

if (
    SignAndSendRawMiddlewareBuilder is None
    and construct_sign_and_send_raw_middleware is None
):  # pragma: no cover - defensive
    raise ImportError("Installed web3.py does not provide a signing middleware")

from blockchain.config.settings import Settings, load_deployment
from blockchain.schemas.backtest_schema import validate_run_id
from blockchain.services.hash_generator import (
    normalize_result_hash,
    result_hash_to_bytes32,
)

DEFAULT_ARTIFACT = (
    Path(__file__).resolve().parent.parent
    / "artifacts"
    / "contracts"
    / "BacktestRegistry.sol"
    / "BacktestRegistry.json"
)


class BlockchainClientError(RuntimeError):
    """Base class for chain interaction failures."""


class ContractNotConfiguredError(BlockchainClientError):
    """Raised when no contract address or ABI can be resolved."""


class TransactionError(BlockchainClientError):
    """Raised when a registration transaction fails or reverts."""


@dataclass(frozen=True)
class OnChainRecord:
    """A record returned by ``BacktestRegistry.getRecord``."""

    run_id: str
    result_hash: str
    strategy_commitment: str
    submitter: str
    block_timestamp: int
    block_number: int | None = None
    transaction_hash: str | None = None


@dataclass(frozen=True)
class RegistrationResult:
    """Metadata for a successful registration transaction."""

    run_id: str
    result_hash: str
    strategy_commitment: str
    submitter: str
    block_timestamp: int
    transaction_hash: str
    block_number: int


def _as_0x_hex(value: Any) -> str:
    """Return a ``0x``-prefixed hex string for HexBytes/bytes values."""

    if hasattr(value, "hex"):
        text = value.hex()
    else:  # pragma: no cover - defensive for unusual provider objects
        text = str(value)
    if text.startswith("0x"):
        return text
    if text.startswith("0X"):
        return "0x" + text[2:]
    return "0x" + text


class BlockchainClient:
    """Minimal client for registering and querying backtest fingerprints."""

    def __init__(
        self,
        settings: Settings,
        *,
        web3: Web3 | None = None,
        contract_address: str | None = None,
        abi: list | None = None,
    ) -> None:
        self.settings = settings
        try:
            self._deployment = load_deployment(settings)
        except ValueError as exc:
            raise ContractNotConfiguredError(str(exc)) from exc

        address = (
            contract_address
            or settings.contract_address
            or self._deployment.get("contract_address")
        )
        if not address:
            raise ContractNotConfiguredError(
                "No contract address configured. Deploy the contract and set "
                "CONTRACT_ADDRESS or point DEPLOYMENT_FILE at a deployment JSON."
            )
        try:
            self.contract_address = Web3.to_checksum_address(address)
        except (TypeError, ValueError) as exc:
            raise ContractNotConfiguredError(
                f"Invalid contract address: {address!r}"
            ) from exc

        resolved_abi = abi if abi is not None else self._load_abi()
        if not isinstance(resolved_abi, list) or not resolved_abi:
            raise ContractNotConfiguredError(
                "Contract ABI is empty. Run `npm run compile` and deploy the "
                "contract, or set CONTRACT_ABI_PATH."
            )
        self.abi = resolved_abi

        self.web3 = web3 or Web3(
            Web3.HTTPProvider(
                settings.rpc_url,
                request_kwargs={"timeout": settings.tx_timeout},
            )
        )
        self._contract = self.web3.eth.contract(
            address=self.contract_address,
            abi=self.abi,
        )
        self._account: Any | None = None
        self._signer_added = False

    def _load_abi(self) -> list | None:
        if self.settings.abi_path is not None:
            path = Path(self.settings.abi_path)
            return self._read_abi_file(path)

        deployment_abi = self._deployment.get("abi")
        if deployment_abi is not None:
            return deployment_abi

        if DEFAULT_ARTIFACT.is_file():
            return self._read_abi_file(DEFAULT_ARTIFACT)
        return None

    @staticmethod
    def _read_abi_file(path: Path) -> list | None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except OSError as exc:
            raise ContractNotConfiguredError(f"Cannot read ABI file {path}: {exc}") from exc
        except json.JSONDecodeError as exc:
            raise ContractNotConfiguredError(f"Invalid ABI JSON in {path}: {exc}") from exc
        if isinstance(data, dict):
            data = data.get("abi")
        return data if isinstance(data, list) else None

    def is_connected(self) -> bool:
        try:
            return bool(self.web3.is_connected())
        except Exception:
            return False

    def _check_connection(self) -> None:
        if not self.is_connected():
            raise BlockchainClientError(
                f"Cannot connect to Ethereum node at {self.settings.rpc_url}"
            )

        expected = self.settings.chain_id
        if expected is None:
            expected = self._deployment.get("chain_id")
        if expected is not None:
            try:
                actual = int(self.web3.eth.chain_id)
            except Exception as exc:
                raise BlockchainClientError(
                    f"Cannot read chain id from {self.settings.rpc_url}: {exc}"
                ) from exc
            if actual != int(expected):
                raise BlockchainClientError(
                    f"Connected chain id {actual} does not match expected {expected}"
                )

    def _get_account(self) -> Any:
        if self._account is not None:
            return self._account
        if not self.settings.private_key:
            raise BlockchainClientError(
                "SUBMITTER_PRIVATE_KEY is required to submit transactions"
            )
        try:
            self._account = self.web3.eth.account.from_key(self.settings.private_key)
        except Exception as exc:
            raise BlockchainClientError("Invalid SUBMITTER_PRIVATE_KEY") from exc
        return self._account

    def _add_signer(self) -> Any:
        account = self._get_account()
        if not self._signer_added:
            if SignAndSendRawMiddlewareBuilder is not None:
                middleware = SignAndSendRawMiddlewareBuilder.build(account)
            else:
                middleware = construct_sign_and_send_raw_middleware(account)
            self.web3.middleware_onion.add(middleware)
            self._signer_added = True
        return account

    def register_backtest(
        self,
        run_id: str,
        result_hash: str | bytes | bytearray,
        strategy_commitment: str | bytes | bytearray,
    ) -> RegistrationResult:
        """Submit ``run_id``, its public fingerprint and private commitment.

        ``result_hash`` is the SHA-256 digest of the public report half;
        ``strategy_commitment`` commits to the private half (config + fills)
        without revealing it. The transaction is signed locally with
        ``SUBMITTER_PRIVATE_KEY``. A duplicate Run ID, an invalid hash or a
        reverted transaction raises :class:`TransactionError`.
        """

        run_id = validate_run_id(run_id)
        digest = normalize_result_hash(result_hash)
        commitment = normalize_result_hash(strategy_commitment)
        account = self._add_signer()
        self._check_connection()

        try:
            tx_hash = self._contract.functions.register(
                run_id,
                result_hash_to_bytes32(digest),
                result_hash_to_bytes32(commitment),
            ).transact({"from": account.address})
        except Exception as exc:
            raise TransactionError(
                f"Registering run {run_id!r} failed: {exc}"
            ) from exc

        try:
            receipt = self.web3.eth.wait_for_transaction_receipt(
                tx_hash, timeout=self.settings.tx_timeout
            )
        except Exception as exc:
            raise TransactionError(
                f"Timed out waiting for transaction {_as_0x_hex(tx_hash)}: {exc}"
            ) from exc

        if receipt.get("status") != 1:
            raise TransactionError(
                f"Transaction {_as_0x_hex(tx_hash)} reverted "
                f"(status={receipt.get('status')!r})"
            )

        try:
            block = self.web3.eth.get_block(receipt["blockNumber"])
            timestamp = int(block["timestamp"])
        except Exception as exc:
            raise BlockchainClientError(
                f"Cannot read block {receipt.get('blockNumber')!r}: {exc}"
            ) from exc

        return RegistrationResult(
            run_id=run_id,
            result_hash=digest,
            strategy_commitment=commitment,
            submitter=Web3.to_checksum_address(account.address),
            block_timestamp=timestamp,
            transaction_hash=_as_0x_hex(tx_hash),
            block_number=int(receipt["blockNumber"]),
        )

    def get_record(self, run_id: str) -> OnChainRecord | None:
        """Return the stored record, or ``None`` when the Run ID is unknown."""

        run_id = validate_run_id(run_id)
        self._check_connection()
        try:
            result_hash, strategy_commitment, submitter, timestamp, exists = (
                self._contract.functions.getRecord(run_id).call()
            )
        except Exception as exc:
            raise BlockchainClientError(
                f"Reading run {run_id!r} failed: {exc}"
            ) from exc

        if not exists:
            return None

        return OnChainRecord(
            run_id=run_id,
            result_hash=normalize_result_hash(result_hash),
            strategy_commitment=normalize_result_hash(strategy_commitment),
            submitter=Web3.to_checksum_address(submitter),
            block_timestamp=int(timestamp),
        )

    def get_result_hash(self, run_id: str) -> str | None:
        """Return the stored 64-character hash, or ``None`` if not registered."""

        record = self.get_record(run_id)
        return None if record is None else record.result_hash

    def record_exists(self, run_id: str) -> bool:
        return self.get_record(run_id) is not None
