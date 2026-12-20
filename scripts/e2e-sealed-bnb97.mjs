// End-to-end live demo of ConfidentialVotingSealed on BNB Smart Chain Testnet
// (chainId 97):
//
//   createDispute -> 3 jurors commit (sealed) -> wait for commit deadline
//   -> 3 jurors reveal -> wait for reveal deadline -> finalize
//
// The deployer wallet is juror 0 (choice = ReleaseToFreelancer), and two
// throwaway generated wallets are jurors 1 and 2 (choice = RefundClient), so
// the expected outcome is RefundClient (tallies 1, 2, 0).
//
// Usage: node scripts/e2e-sealed-bnb97.mjs
// Writes deployments/bnb97.sealed.e2e.json
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import "dotenv/config";

const CHAIN_ID = 97n;
const RPC_URL = process.env.RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const ARTIFACT_PATH = path.resolve("artifacts/contracts/ConfidentialVotingSealed.sol/ConfidentialVotingSealed.json");
const DEPLOYMENT_PATH = path.resolve("deployments/bnb97.sealed.json");
const JURORS_PATH = path.resolve("deployments/bnb97.sealed.jurors.local.json");
const RESULT_PATH = path.resolve("deployments/bnb97.sealed.e2e.json");

const COMMIT_WINDOW = 30; // seconds from create tx block timestamp
const REVEAL_WINDOW = 35; // seconds after commit deadline
const JUROR_FUNDING = ethers.parseEther("0.00002"); // ~2-3 txs at 0.1 gwei
const CHOICES = [0, 1, 1]; // juror0=Release, juror1=Refund, juror2=Refund -> RefundClient (1,2,0)
const QUORUM = 2;
const OUTCOME_NAMES = ["None", "ReleaseToFreelancer", "RefundClient", "Split"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function getOrCreateJurorKeys() {
  if (fs.existsSync(JURORS_PATH)) {
    const saved = loadJson(JURORS_PATH);
    if (Array.isArray(saved.keys) && saved.keys.length === 2) return saved.keys;
  }
  const keys = [0, 1].map(() => ethers.Wallet.createRandom().privateKey);
  fs.mkdirSync(path.dirname(JURORS_PATH), { recursive: true });
  fs.writeFileSync(
    JURORS_PATH,
    JSON.stringify({ note: "throwaway testnet jurors - do not reuse", keys }, null, 2) + "\n"
  );
  return keys;
}

function findEvent(receipt, contract, name) {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== contract.target.toLowerCase()) continue;
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed && parsed.name === name) return parsed;
    } catch {}
  }
  return null;
}

async function waitForTimestamp(provider, target, label) {
  for (;;) {
    const block = await provider.getBlock("latest");
    const now = block.timestamp;
    if (now >= target) return now;
    const left = target - now;
    console.log(`      waiting for ${label}: ~${left}s left (block timestamp ${now})`);
    await sleep(Math.min(5000, Math.max(1500, left * 1000)));
  }
}

async function main() {
  if (!fs.existsSync(DEPLOYMENT_PATH)) throw new Error("Missing deployments/bnb97.sealed.json - run deploy-sealed-bnb97.mjs first.");
  const artifact = loadJson(ARTIFACT_PATH);
  const deployment = loadJson(DEPLOYMENT_PATH);
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error("PRIVATE_KEY missing in .env");

  const provider = new ethers.JsonRpcProvider(RPC_URL, Number(CHAIN_ID), { staticNetwork: true });
  const adminWallet = new ethers.Wallet(pk, provider);
  const adminAddress = await adminWallet.getAddress();
  const votingAddress = ethers.getAddress(deployment.address);
  const voting = new ethers.Contract(votingAddress, artifact.abi, adminWallet);

  const jurorWallets = [adminWallet, ...getOrCreateJurorKeys().map((k) => new ethers.Wallet(k, provider))];
  const jurors = await Promise.all(jurorWallets.map((w) => w.getAddress()));
  console.log("Contract:", votingAddress);
  console.log("Admin:   ", adminAddress, "| balance", ethers.formatEther(await provider.getBalance(adminAddress)), "tBNB");
  console.log("Jurors:  ", jurors.join(", "));

  // Fund the two generated jurors for gas (commit + reveal).
  for (let i = 1; i < jurors.length; i++) {
    const bal = await provider.getBalance(jurors[i]);
    if (bal < JUROR_FUNDING) {
      const tx = await adminWallet.sendTransaction({ to: jurors[i], value: JUROR_FUNDING - bal });
      await tx.wait();
      console.log(`Funded juror ${i} (${jurors[i]}) with ${ethers.formatEther(JUROR_FUNDING - bal)} tBNB, tx ${tx.hash}`);
    }
  }

  // ------------------------------------------------------------ createDispute
  const now = (await provider.getBlock("latest")).timestamp;
  const commitDeadline = now + COMMIT_WINDOW;
  const revealDeadline = commitDeadline + REVEAL_WINDOW;
  const dealId = ethers.id(`synq-sealed-deal-${Date.now()}`);
  console.log("\n[1/6] createDispute ...");
  console.log(`      commitDeadline=${commitDeadline} (+${COMMIT_WINDOW}s), revealDeadline=${revealDeadline} (+${REVEAL_WINDOW}s)`);
  const createTx = await voting.createDispute(dealId, jurors, commitDeadline, revealDeadline, QUORUM);
  const createReceipt = await createTx.wait();
  const created = findEvent(createReceipt, voting, "DisputeCreated");
  if (!created) throw new Error("DisputeCreated event not found");
  const disputeId = created.args.disputeId;
  console.log(`      disputeId=${disputeId} tx=${createTx.hash} block=${createReceipt.blockNumber} gas=${createReceipt.gasUsed}`);

  // --------------------------------------------------------------- commit x3
  console.log("\n[2/6] Committing sealed votes (commitments only, choices hidden) ...");
  const salts = jurors.map(() => ethers.hexlify(ethers.randomBytes(32)));
  const commitments = [];
  const txs = { createDispute: createTx.hash, commits: [], reveals: [] };
  for (let i = 0; i < jurors.length; i++) {
    const commitment = await voting.computeCommitment(disputeId, jurors[i], CHOICES[i], salts[i]);
    commitments.push(commitment);
    const tx = await voting.connect(jurorWallets[i]).commitVote(disputeId, commitment);
    const receipt = await tx.wait();
    if (!findEvent(receipt, voting, "CommitmentSubmitted")) throw new Error(`CommitmentSubmitted event missing for juror ${i}`);
    txs.commits.push(tx.hash);
    console.log(`      juror ${i} (${jurors[i]}) commit=${commitment} tx=${tx.hash} gas=${receipt.gasUsed}`);
  }

  // ------------------------------------------------------------ reveal phase
  console.log("\n[3/6] Waiting for commit deadline, then revealing ...");
  await waitForTimestamp(provider, commitDeadline, "commit deadline");

  for (let i = 0; i < jurors.length; i++) {
    const tx = await voting.connect(jurorWallets[i]).revealVote(disputeId, CHOICES[i], salts[i]);
    const receipt = await tx.wait();
    if (!findEvent(receipt, voting, "VoteRevealed")) throw new Error(`VoteRevealed event missing for juror ${i}`);
    txs.reveals.push(tx.hash);
    console.log(`      juror ${i} revealed choice=${CHOICES[i]} tx=${tx.hash} gas=${receipt.gasUsed}`);
  }
  const mid = await voting.getDispute(disputeId);
  console.log(
    `      revealCount=${mid.revealCount}/${mid.quorum} quorum | tallies release=${mid.releaseVotes} refund=${mid.refundVotes} split=${mid.splitVotes}`
  );

  // ------------------------------------------------------------ finalize
  console.log("\n[4/6] Waiting for reveal deadline, then finalizing ...");
  await waitForTimestamp(provider, revealDeadline + 1, "reveal deadline");
  const finTx = await voting.finalize(disputeId);
  const finReceipt = await finTx.wait();
  const finalized = findEvent(finReceipt, voting, "DisputeFinalized");
  if (!finalized) throw new Error("DisputeFinalized event missing");
  txs.finalize = finTx.hash;
  console.log(`      finalize tx=${finTx.hash} gas=${finReceipt.gasUsed}`);

  // ------------------------------------------------------------------ verify
  console.log("\n[5/6] Verifying on-chain state ...");
  const d = await voting.getDispute(disputeId);
  const outcome = Number(d.outcome);
  if (!d.finalized) throw new Error("Dispute not finalized");
  if (!d.cancelled) console.log("      finalized=true, cancelled=false");
  if (Number(d.releaseVotes) !== 1 || Number(d.refundVotes) !== 2 || Number(d.splitVotes) !== 0) {
    throw new Error(`Unexpected tallies: ${d.releaseVotes},${d.refundVotes},${d.splitVotes}`);
  }
  if (outcome !== 2) throw new Error(`Unexpected outcome: ${outcome}`);
  console.log(`      outcome=${outcome} (${OUTCOME_NAMES[outcome]}), tallies=${d.releaseVotes},${d.refundVotes},${d.splitVotes}`);

  for (let i = 0; i < jurors.length; i++) {
    const b = await voting.getBallot(disputeId, jurors[i]);
    console.log(`      juror ${i} ballot: committed=${b.committed} revealed=${b.revealed} choice=${b.choice}`);
  }

  // ------------------------------------------------------------------ result
  console.log("\n[6/6] Saving result ...");
  const result = {
    chainId: Number(CHAIN_ID),
    contract: votingAddress,
    disputeId: Number(disputeId),
    dealId,
    creator: adminAddress,
    jurors,
    choices: CHOICES,
    salts,
    commitments,
    quorum: QUORUM,
    commitDeadline,
    revealDeadline,
    tallies: { release: Number(d.releaseVotes), refund: Number(d.refundVotes), split: Number(d.splitVotes) },
    outcome,
    outcomeName: OUTCOME_NAMES[outcome],
    txs,
    timestamp: new Date().toISOString(),
  };
  fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2) + "\n");
  console.log("Saved:", RESULT_PATH);
  console.log("Admin balance after:", ethers.formatEther(await provider.getBalance(adminAddress)), "tBNB");
}

main().catch((err) => {
  console.error("\nE2E failed:", err?.message || err);
  if (err?.stack) console.error(err.stack.split("\n").slice(0, 5).join("\n"));
  process.exit(1);
});
