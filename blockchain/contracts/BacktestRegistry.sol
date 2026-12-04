// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BacktestRegistry
/// @notice Stores immutable fingerprints of an off-chain backtest report.
/// @dev The full report stays off-chain. Only the Run ID, SHA-256 public result
///      hash, SHA-256 private strategy commitment, submitter address and block
///      timestamp are persisted. The public hash lets a seeker verify the
///      published performance without seeing the strategy parameters; the
///      commitment binds the provider to the hidden parameters for disputes.
contract BacktestRegistry {
    struct BacktestRecord {
        bytes32 resultHash;
        bytes32 strategyCommitment;
        address submitter;
        uint256 timestamp;
        bool exists;
    }

    mapping(string => BacktestRecord) private _records;

    event BacktestRegistered(
        string runId,
        bytes32 resultHash,
        bytes32 strategyCommitment,
        address indexed submitter,
        uint256 timestamp
    );

    error EmptyRunId();
    error EmptyResultHash();
    error EmptyStrategyCommitment();
    error AlreadyRegistered(string runId);

    /// @notice Register a backtest report fingerprint and strategy commitment.
    /// @param runId Unique identifier of the backtest run.
    /// @param resultHash SHA-256 digest of the public report half, as bytes32.
    /// @param strategyCommitment SHA-256 digest of the private report half.
    function register(
        string calldata runId,
        bytes32 resultHash,
        bytes32 strategyCommitment
    ) external {
        if (bytes(runId).length == 0) {
            revert EmptyRunId();
        }
        if (resultHash == bytes32(0)) {
            revert EmptyResultHash();
        }
        if (strategyCommitment == bytes32(0)) {
            revert EmptyStrategyCommitment();
        }
        if (_records[runId].exists) {
            revert AlreadyRegistered(runId);
        }

        _records[runId] = BacktestRecord({
            resultHash: resultHash,
            strategyCommitment: strategyCommitment,
            submitter: msg.sender,
            timestamp: block.timestamp,
            exists: true
        });

        emit BacktestRegistered(
            runId,
            resultHash,
            strategyCommitment,
            msg.sender,
            block.timestamp
        );
    }

    /// @notice Look up a stored record. `exists` is false when the Run ID is unknown.
    function getRecord(string calldata runId)
        external
        view
        returns (
            bytes32 resultHash,
            bytes32 strategyCommitment,
            address submitter,
            uint256 timestamp,
            bool exists
        )
    {
        BacktestRecord storage record = _records[runId];
        return (
            record.resultHash,
            record.strategyCommitment,
            record.submitter,
            record.timestamp,
            record.exists
        );
    }

    /// @notice Convenience check used by clients and tests.
    function recordExists(string calldata runId) external view returns (bool) {
        return _records[runId].exists;
    }
}
