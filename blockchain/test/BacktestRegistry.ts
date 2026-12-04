import { expect } from "chai";
import { ethers } from "hardhat";

const RUN_ID = "run-20261112T101500Z-deadbeef";
const OTHER_RUN_ID = "run-20261112T101500Z-cafebabe";
const RESULT_HASH = ethers.keccak256(ethers.toUtf8Bytes("canonical-report-v1"));
const STRATEGY_COMMITMENT = ethers.keccak256(ethers.toUtf8Bytes("private-strategy-v1"));

async function deployRegistry() {
  const [submitter, other] = await ethers.getSigners();
  const factory = await ethers.getContractFactory("BacktestRegistry");
  const registry = await factory.deploy();
  await registry.waitForDeployment();
  return { registry, submitter, other };
}

describe("BacktestRegistry", () => {
  it("stores the hashes, submitter and block timestamp", async () => {
    const { registry, submitter } = await deployRegistry();

    const transaction = await registry
      .connect(submitter)
      .register(RUN_ID, RESULT_HASH, STRATEGY_COMMITMENT);
    const receipt = await transaction.wait();
    const block = await ethers.provider.getBlock(receipt!.blockNumber);
    const record = await registry.getRecord(RUN_ID);

    expect(record.exists).to.equal(true);
    expect(record.resultHash).to.equal(RESULT_HASH);
    expect(record.strategyCommitment).to.equal(STRATEGY_COMMITMENT);
    expect(record.submitter).to.equal(submitter.address);
    expect(record.timestamp).to.equal(BigInt(block!.timestamp));
  });

  it("emits BacktestRegistered", async () => {
    const { registry, submitter } = await deployRegistry();

    await expect(registry.connect(submitter).register(RUN_ID, RESULT_HASH, STRATEGY_COMMITMENT))
      .to.emit(registry, "BacktestRegistered")
      .withArgs(RUN_ID, RESULT_HASH, STRATEGY_COMMITMENT, submitter.address, (timestamp: bigint) => {
        return timestamp > 0n;
      });
  });

  it("rejects a duplicate Run ID", async () => {
    const { registry, submitter, other } = await deployRegistry();

    await registry.connect(submitter).register(RUN_ID, RESULT_HASH, STRATEGY_COMMITMENT);

    await expect(
      registry.connect(submitter).register(RUN_ID, RESULT_HASH, STRATEGY_COMMITMENT)
    ).to.be.revertedWithCustomError(registry, "AlreadyRegistered");

    await expect(
      registry.connect(other).register(RUN_ID, RESULT_HASH, STRATEGY_COMMITMENT)
    ).to.be.revertedWithCustomError(registry, "AlreadyRegistered");
  });

  it("rejects an empty Run ID", async () => {
    const { registry, submitter } = await deployRegistry();

    await expect(
      registry.connect(submitter).register("", RESULT_HASH, STRATEGY_COMMITMENT)
    ).to.be.revertedWithCustomError(registry, "EmptyRunId");
  });

  it("rejects a zero result hash", async () => {
    const { registry, submitter } = await deployRegistry();

    await expect(
      registry.connect(submitter).register(RUN_ID, ethers.ZeroHash, STRATEGY_COMMITMENT)
    ).to.be.revertedWithCustomError(registry, "EmptyResultHash");
  });

  it("rejects a zero strategy commitment", async () => {
    const { registry, submitter } = await deployRegistry();

    await expect(
      registry.connect(submitter).register(RUN_ID, RESULT_HASH, ethers.ZeroHash)
    ).to.be.revertedWithCustomError(registry, "EmptyStrategyCommitment");
  });

  it("returns exists=false for an unknown Run ID", async () => {
    const { registry } = await deployRegistry();

    const record = await registry.getRecord(OTHER_RUN_ID);

    expect(record.exists).to.equal(false);
    expect(await registry.recordExists(OTHER_RUN_ID)).to.equal(false);
  });

  it("keeps records independent by Run ID", async () => {
    const { registry, submitter } = await deployRegistry();
    const secondHash = ethers.keccak256(ethers.toUtf8Bytes("second-report"));
    const secondCommitment = ethers.keccak256(ethers.toUtf8Bytes("second-private"));

    await registry.connect(submitter).register(RUN_ID, RESULT_HASH, STRATEGY_COMMITMENT);
    await registry.connect(submitter).register(OTHER_RUN_ID, secondHash, secondCommitment);

    const first = await registry.getRecord(RUN_ID);
    const second = await registry.getRecord(OTHER_RUN_ID);

    expect(first.resultHash).to.equal(RESULT_HASH);
    expect(first.strategyCommitment).to.equal(STRATEGY_COMMITMENT);
    expect(second.resultHash).to.equal(secondHash);
    expect(second.strategyCommitment).to.equal(secondCommitment);
    expect(await registry.recordExists(RUN_ID)).to.equal(true);
    expect(await registry.recordExists(OTHER_RUN_ID)).to.equal(true);
  });
});
