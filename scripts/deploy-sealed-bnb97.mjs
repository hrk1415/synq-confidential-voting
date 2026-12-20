// Deploys ConfidentialVotingSealed (commit-reveal sealed voting) to BNB Smart
// Chain Testnet (chainId 97) and writes deployments/bnb97.sealed.json.
//
// Usage:
//   node scripts/deploy-sealed-bnb97.mjs
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import "dotenv/config";

const CHAIN_ID = 97n;
const RPC_URL = process.env.RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const ARTIFACT_PATH = path.resolve("artifacts/contracts/ConfidentialVotingSealed.sol/ConfidentialVotingSealed.json");
const DEPLOYMENTS_DIR = path.resolve("deployments");
const DEPLOYMENT_PATH = path.join(DEPLOYMENTS_DIR, "bnb97.sealed.json");

async function main() {
  if (!fs.existsSync(ARTIFACT_PATH)) {
    throw new Error(`Artifact not found at ${ARTIFACT_PATH}. Run: npx hardhat compile`);
  }
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error("PRIVATE_KEY is missing (set it in .env).");

  const provider = new ethers.JsonRpcProvider(RPC_URL, Number(CHAIN_ID), { staticNetwork: true });
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) {
    throw new Error(`Wrong chain: expected 97, RPC reports ${network.chainId}`);
  }

  const wallet = new ethers.Wallet(pk, provider);
  const deployer = await wallet.getAddress();
  const balance = await provider.getBalance(deployer);

  console.log("Network:  BNB Smart Chain Testnet (chainId 97)");
  console.log("RPC:     ", RPC_URL);
  console.log("Deployer:", deployer);
  console.log("Balance: ", ethers.formatEther(balance), "tBNB");

  const artifact = JSON.parse(fs.readFileSync(ARTIFACT_PATH, "utf8"));
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);
  const estimated = await provider.estimateGas({ data: artifact.bytecode, from: deployer });
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? 100_000_000n;
  console.log(
    "Deploy estimate:",
    estimated.toString(),
    "gas ×",
    gasPrice.toString(),
    "wei =",
    ethers.formatEther(estimated * gasPrice),
    "tBNB"
  );
  if (balance <= estimated * gasPrice) {
    throw new Error(
      `Deployer ${deployer} balance ${ethers.formatEther(balance)} tBNB is not enough for deployment (${ethers.formatEther(
        estimated * gasPrice
      )} tBNB + gas). Fund it with tBNB and retry.`
    );
  }

  console.log("\nDeploying ConfidentialVotingSealed...");
  const contract = await factory.deploy();
  const deploymentTx = contract.deploymentTransaction();
  console.log("Deploy tx:", deploymentTx.hash);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  const receipt = await deploymentTx.wait();
  const block = await provider.getBlock(receipt.blockNumber);

  const deployed = {
    chainId: Number(CHAIN_ID),
    network: "bnb-testnet",
    contract: "ConfidentialVotingSealed",
    address,
    admin: deployer,
    deployer,
    deployTxHash: deploymentTx.hash,
    blockNumber: receipt.blockNumber,
    deployedAt: new Date((block?.timestamp ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
  };

  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  fs.writeFileSync(DEPLOYMENT_PATH, JSON.stringify(deployed, null, 2) + "\n");
  console.log("\nDeployed:", address);
  console.log("Saved:   ", DEPLOYMENT_PATH);
  console.log("Explorer: https://testnet.bscscan.com/address/" + address);
  console.log("Balance after:", ethers.formatEther(await provider.getBalance(deployer)), "tBNB");
}

main().catch((err) => {
  console.error("\nDeploy failed:", err?.message || err);
  process.exit(1);
});
