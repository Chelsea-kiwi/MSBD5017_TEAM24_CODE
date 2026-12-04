import { artifacts, ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main(): Promise<void> {
  const signers = await ethers.getSigners();
  if (signers.length === 0) {
    throw new Error(
      "No signer available. Start `npx hardhat node` or configure SEPOLIA_PRIVATE_KEY."
    );
  }
  const deployer = signers[0];

  const factory = await ethers.getContractFactory("BacktestRegistry");
  const contract = await factory.deploy();
  await contract.waitForDeployment();

  const address = await contract.getAddress();
  const transaction = contract.deploymentTransaction();
  const receipt = transaction ? await transaction.wait() : null;
  const block =
    receipt !== null ? await ethers.provider.getBlock(receipt.blockNumber) : null;
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const artifact = await artifacts.readArtifact("BacktestRegistry");

  const deployment = {
    network: network.name,
    chain_id: chainId,
    contract_address: address,
    deployer: deployer.address,
    deploy_tx_hash: transaction?.hash ?? null,
    deploy_block_number: receipt?.blockNumber ?? null,
    deployed_at:
      block !== null
        ? new Date(Number(block.timestamp) * 1000).toISOString()
        : new Date().toISOString(),
    abi: artifact.abi,
  };

  const deploymentDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(deploymentDir, { recursive: true });
  const deploymentPath = path.join(deploymentDir, `${network.name}.json`);
  fs.writeFileSync(
    deploymentPath,
    `${JSON.stringify(deployment, null, 2)}\n`,
    "utf8"
  );

  console.log(`BacktestRegistry deployed to ${address}`);
  console.log(`Network: ${network.name} (chain id ${chainId})`);
  console.log(`Deployment metadata: ${deploymentPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
