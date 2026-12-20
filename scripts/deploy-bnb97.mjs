// Deploys ConfidentialVotingPrimus (real Primus 97 integration) to BNB Smart
// Chain Testnet (chainId 97).
//
// Usage:
//   npx hardhat compile
//   node scripts/deploy-bnb97.mjs
//
// Env (from .env):
//   PRIVATE_KEY   funded BNB Testnet 97 deployer key (testnet only!)
//   RPC_URL       optional, defaults to public BSC testnet RPC
//   ADMIN_ADDRESS optional, defaults to the deployer address
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import "dotenv/config";

const CHAIN_ID = 97n;
const RPC_URL = process.env.RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const ARTIFACT_PATH = path.resolve(
  "artifacts/contracts/primus/ConfidentialVotingPrimus.sol/ConfidentialVotingPrimus.json"
);
const DEPLOYMENTS_DIR = path.resolve("deployments");
const DEPLOYMENT_PATH = path.join(DEPLOYMENTS_DIR, "bnb97.json");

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
  const admin = process.env.ADMIN_ADDRESS ? ethers.getAddress(process.env.ADMIN_ADDRESS) : deployer;
  const balance = await provider.getBalance(deployer);

  console.log("Network:  BNB Smart Chain Testnet (chainId 97)");
  console.log("RPC:     ", RPC_URL);
  console.log("Deployer:", deployer);
  console.log("Admin:   ", admin);
  console.log("Balance: ", ethers.formatEther(balance), "tBNB");

  if (balance === 0n) {
    throw new Error(
      `Deployer ${deployer} has 0 tBNB. Fund it from a BNB testnet faucet, then re-run.`
    );
  }

  const artifact = JSON.parse(fs.readFileSync(ARTIFACT_PATH, "utf8"));
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);
  console.log("\nDeploying ConfidentialVotingPrimus...");
  const contract = await factory.deploy(admin);
  const deploymentTx = contract.deploymentTransaction();
  console.log("Deploy tx:", deploymentTx.hash);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  const receipt = await deploymentTx.wait();
  const block = await provider.getBlock(receipt.blockNumber);

  const deployed = {
    chainId: Number(CHAIN_ID),
    network: "bnb-testnet",
    contract: "ConfidentialVotingPrimus",
    address,
    admin,
    deployer,
    deployTxHash: deploymentTx.hash,
    blockNumber: receipt.blockNumber,
    deployedAt: new Date((block?.timestamp ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    systemContracts: {
      acl: await contract.ACL_ADDRESS(),
      fheExecutor: await contract.FHE_EXECUTOR_ADDRESS(),
      decryption: await contract.DECRYPTION_ADDRESS(),
    },
  };

  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  fs.writeFileSync(DEPLOYMENT_PATH, JSON.stringify(deployed, null, 2) + "\n");
  console.log("\nDeployed:", address);
  console.log("Saved:   ", DEPLOYMENT_PATH);
  console.log("Explorer: https://testnet.bscscan.com/address/" + address);
}

main().catch((err) => {
  console.error("\nDeploy failed:", err?.message || err);
  process.exit(1);
});
