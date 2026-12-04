"""Tests for the Web3.py client.

Unit tests use a small fake Web3 object so they do not need a running node.
``test_live_register_and_get`` is an opt-in integration test.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import uuid

import pytest

from blockchain.config.settings import Settings
from blockchain.services.blockchain_client import (
    BlockchainClient,
    BlockchainClientError,
    ContractNotConfiguredError,
)
from blockchain.services.hash_generator import (
    normalize_result_hash,
    result_hash_to_bytes32,
)

SUBMITTER = "0x" + "22" * 20


class _FakeCall:
    def __init__(self, result):
        self._result = result

    def call(self):
        return self._result


class _FakeFunctions:
    def __init__(self, result):
        self._result = result

    def getRecord(self, run_id):  # noqa: N802 - mirrors the Solidity ABI name
        return _FakeCall(self._result)


class _FakeContract:
    def __init__(self, result):
        self.functions = _FakeFunctions(result)


class _FakeEth:
    chain_id = 31337

    def __init__(self, contract):
        self._contract = contract

    def contract(self, address, abi):
        return self._contract


class _FakeWeb3:
    def __init__(self, result):
        self.eth = _FakeEth(_FakeContract(result))

    def is_connected(self):
        return True


def _settings(tmp_path: Path) -> Settings:
    return Settings(
        network="test",
        rpc_url="http://unused.invalid",
        contract_address="0x" + "11" * 20,
        deployment_file=tmp_path / "missing-deployment.json",
    )


def _client(tmp_path: Path, result) -> BlockchainClient:
    return BlockchainClient(
        _settings(tmp_path),
        web3=_FakeWeb3(result),
        abi=[{"type": "function", "name": "getRecord"}],
    )


def test_get_record_parses_on_chain_values(tmp_path):
    digest = "ab" * 32
    commitment = "cd" * 32
    client = _client(
        tmp_path,
        (bytes.fromhex(digest), bytes.fromhex(commitment), SUBMITTER, 1_700_000_000, True),
    )

    record = client.get_record("run-20261112T101500Z-a1b2c3d4")

    assert record is not None
    assert record.result_hash == digest
    assert record.strategy_commitment == commitment
    assert record.submitter == SUBMITTER
    assert record.block_timestamp == 1_700_000_000
    assert client.get_result_hash(record.run_id) == digest
    assert client.record_exists(record.run_id)


def test_get_record_returns_none_when_missing(tmp_path):
    client = _client(tmp_path, (bytes(32), bytes(32), "0x" + "00" * 20, 0, False))
    assert client.get_record("run-missing") is None
    assert client.get_result_hash("run-missing") is None
    assert client.record_exists("run-missing") is False


def test_missing_contract_configuration_raises(tmp_path):
    settings = Settings(
        network="test",
        rpc_url="http://unused.invalid",
        deployment_file=tmp_path / "missing-deployment.json",
    )
    with pytest.raises(ContractNotConfiguredError, match="No contract address"):
        BlockchainClient(settings)


def test_register_requires_a_private_key(tmp_path):
    client = _client(tmp_path, (bytes(32), bytes(32), "0x" + "00" * 20, 0, False))
    with pytest.raises(BlockchainClientError, match="SUBMITTER_PRIVATE_KEY"):
        client.register_backtest("run-20261112T101500Z-a1b2c3d4", "ab" * 32, "cd" * 32)


def test_invalid_run_id_is_rejected(tmp_path):
    client = _client(tmp_path, (bytes(32), bytes(32), "0x" + "00" * 20, 0, False))
    with pytest.raises(ValueError, match="run_id"):
        client.get_record("bad/run/id")


def test_hash_helpers_are_consistent():
    digest = "ef" * 32
    assert normalize_result_hash("0x" + digest) == digest
    assert result_hash_to_bytes32(digest) == bytes.fromhex(digest)


@pytest.mark.skipif(
    os.getenv("BLOCKCHAIN_INTEGRATION") != "1",
    reason="set BLOCKCHAIN_INTEGRATION=1 and run a deployed node to enable",
)
def test_live_register_and_get():
    settings = Settings.from_env()
    client = BlockchainClient(settings)
    run_id = "pytest-" + uuid.uuid4().hex
    digest = hashlib.sha256(run_id.encode("utf-8")).hexdigest()
    commitment = hashlib.sha256(("private-" + run_id).encode("utf-8")).hexdigest()

    registration = client.register_backtest(run_id, digest, commitment)
    assert registration.run_id == run_id
    assert registration.result_hash == digest
    assert registration.strategy_commitment == commitment

    record = client.get_record(run_id)
    assert record is not None
    assert record.run_id == run_id
    assert record.result_hash == digest
    assert record.strategy_commitment == commitment
    assert record.submitter == registration.submitter
    assert record.block_timestamp == registration.block_timestamp
    assert client.record_exists(run_id)
