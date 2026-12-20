import "@nomicfoundation/hardhat-ethers";
import * as dotenv from "dotenv";
import type { HardhatUserConfig } from "hardhat/config";

dotenv.config();

const RPC_URL = process.env.RPC_URL || "https://bsc-testnet-rpc.publicnode.com";

/**
 * Local ephemeral chain that FORKS the live BNB Smart Chain Testnet (97)
 * state. Used only for smoke-testing the real 97 integration contract against
 * the real deployed Primus system contracts without spending tBNB.
 *
 * Run: npx hardhat --config hardhat.fork97.config.ts run scripts/fork-smoke-bnb97.ts
 */
const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
    },
  },
  networks: {
    hardhat: {
      chainId: 97,
      forking: {
        url: RPC_URL,
        enabled: true,
      },
      accounts: {
        count: 10,
        accountsBalance: "1000000000000000000000", // 1000 tBNB per local account
      },
    },
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache-fork97",
    artifacts: "./artifacts",
  },
};

export default config;
