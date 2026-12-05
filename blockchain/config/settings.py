"""Environment-backed configuration for the blockchain integration layer.

Secrets (private keys, RPC URLs containing API keys) are read from the
process environment or ``blockchain/.env`` and are never hard-coded.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path

from dotenv import load_dotenv

BLOCKCHAIN_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = BLOCKCHAIN_DIR.parent
DEFAULT_RPC_URL = "http://127.0.0.1:8545"
DEFAULT_TX_TIMEOUT = 120.0


def load_environment() -> None:
    """Load ``blockchain/.env`` and fall back to root ``.env`` without overriding existing variables."""

    load_dotenv(BLOCKCHAIN_DIR / ".env", override=False)
    load_dotenv(REPO_ROOT / ".env", override=False)


def _optional(name: str) -> str | None:
    value = os.getenv(name)
    if value is None:
        return None
    value = value.strip()
    return value or None


def _env_path(name: str) -> Path | None:
    raw = _optional(name)
    if raw is None:
        return None
    path = Path(raw).expanduser()
    return path if path.is_absolute() else REPO_ROOT / path


def _positive_float(name: str, default: float) -> float:
    raw = _optional(name)
    if raw is None:
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be a number") from exc
    if not value > 0:
        raise ValueError(f"{name} must be positive")
    return value


@dataclass(frozen=True)
class Settings:
    """Connection settings for one Ethereum-compatible network."""

    network: str = "localhost"
    rpc_url: str = DEFAULT_RPC_URL
    chain_id: int | None = None
    contract_address: str | None = None
    deployment_file: Path | None = None
    abi_path: Path | None = None
    private_key: str | None = None
    tx_timeout: float = DEFAULT_TX_TIMEOUT

    def deployment_path(self) -> Path:
        if self.deployment_file is not None:
            return Path(self.deployment_file)
        return BLOCKCHAIN_DIR / "deployments" / f"{self.network}.json"

    @classmethod
    def from_env(cls) -> "Settings":
        load_environment()

        network = _optional("BLOCKCHAIN_NETWORK") or "localhost"
        rpc_url = _optional("WEB3_RPC_URL")
        private_key = _optional("SUBMITTER_PRIVATE_KEY")

        # The Hardhat tooling uses SEPOLIA_* names. Reuse them for Python so the
        # same blockchain/.env can drive deployment and registration. Prefer the
        # network-specific values so a leftover WEB3_RPC_URL pointing at a local
        # node cannot silently win when the user switches to Sepolia.
        if network == "sepolia":
            rpc_url = _optional("SEPOLIA_RPC_URL") or rpc_url
            private_key = _optional("SEPOLIA_PRIVATE_KEY") or private_key

        rpc_url = rpc_url or DEFAULT_RPC_URL

        chain_id: int | None = None
        chain_raw = _optional("CHAIN_ID")
        if chain_raw is not None:
            try:
                chain_id = int(chain_raw)
            except ValueError as exc:
                raise ValueError("CHAIN_ID must be an integer") from exc

        return cls(
            network=network,
            rpc_url=rpc_url,
            chain_id=chain_id,
            contract_address=_optional("CONTRACT_ADDRESS"),
            deployment_file=_env_path("DEPLOYMENT_FILE"),
            abi_path=_env_path("CONTRACT_ABI_PATH"),
            private_key=private_key,
            tx_timeout=_positive_float("TX_TIMEOUT", DEFAULT_TX_TIMEOUT),
        )


def load_deployment(settings: Settings) -> dict:
    """Return deployment metadata for the configured network.

    The deployment file is written by ``scripts/deploy.ts`` and normally
    contains ``contract_address``, ``chain_id``, deployment transaction details
    and the contract ABI. A missing file yields an empty mapping so callers can
    fall back to environment overrides.
    """

    path = settings.deployment_path()
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Cannot read deployment file {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"Deployment file {path} must contain a JSON object")
    return data
