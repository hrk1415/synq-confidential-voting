// End-to-end real-flow demo for ConfidentialVotingPrimus on BNB Smart Chain
// Testnet (chainId 97):
//
//   createDispute -> encrypt (real @primuslabs/fhetransform-sdk) -> vote x3
//   -> closeVoting -> publicDecrypt (real SDK + KMS) -> finalize
//
// Usage:
//   node scripts/e2e-bnb97.mjs
//
// Prerequisites:
//   - deployments/bnb97.json from scripts/deploy-bnb97.mjs
//   - PRIVATE_KEY in .env = the admin/deployer wallet, funded with enough tBNB
//     (it funds 3 throwaway juror wallets, pays gas for admin txs, and pays
//     the FHE fee for createDispute).
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { FheTransformSDK, FheType } from "@primuslabs/fhetransform-sdk";
import "dotenv/config";

const CHAIN_ID = 97n;
const RPC_URL = process.env.RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const ARTIFACT_PATH = path.resolve(
  "artifacts/contracts/primus/ConfidentialVotingPrimus.sol/ConfidentialVotingPrimus.json"
);
const DEPLOYMENT_PATH = path.resolve("deployments/bnb97.json");
const JURORS_PATH = path.resolve("deployments/bnb97.jurors.local.json");
const RESULT_PATH = path.resolve("deployments/bnb97.e2e.json");

const JUROR_FUNDING = ethers.parseEther("0.0012"); // enough for vote fee (<=0.000936) + gas
const CREATE_DISPUTE_FEE = ethers.parseEther("0.00001"); // trivialEncrypt is free, tiny credit is harmless
const JUROR_CHOICES = [1, 1, 0]; // Refund, Refund, ReleaseToFreelancer -> expect RefundClient (1,2,0)
const QUORUM = 2;

const OUTCOME_NAMES = ["None", "ReleaseToFreelancer", "RefundClient", "Split"];

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function getOrCreateJurors() {
  if (fs.existsSync(JURORS_PATH)) {
    const saved = loadJson(JURORS_PATH);
    if (Array.isArray(saved.keys) && saved.keys.length === JUROR_CHOICES.length) return saved.keys;
  }
  const keys = Array.from({ length: JUROR_CHOICES.length }, () => ethers.Wallet.createRandom().privateKey);
  fs.mkdirSync(path.dirname(JURORS_PATH), { recursive: true });
  fs.writeFileSync(JURORS_PATH, JSON.stringify({ note: "throwaway testnet jurors - do not reuse", keys }, null, 2) + "\n");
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

async function main() {
  if (!fs.existsSync(DEPLOYMENT_PATH)) throw new Error("Missing deployments/bnb97.json - run scripts/deploy-bnb97.mjs first.");
  const artifact = loadJson(ARTIFACT_PATH);
  const deployment = loadJson(DEPLOYMENT_PATH);
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error("PRIVATE_KEY missing in .env");

  const provider = new ethers.JsonRpcProvider(RPC_URL, Number(CHAIN_ID), { staticNetwork: true });
  const adminWallet = new ethers.Wallet(pk, provider);
  const admin = await adminWallet.getAddress();
  const votingAddress = ethers.getAddress(deployment.address);

  console.log("Voting contract:", votingAddress);
  console.log("Admin:          ", admin);
  console.log("Chain:          ", (await provider.getNetwork()).chainId.toString());

  const voting = new ethers.Contract(votingAddress, artifact.abi, adminWallet);

  // ---------------------------------------------------------------- balances
  const adminBalance = await provider.getBalance(admin);
  console.log("Admin balance:  ", ethers.formatEther(adminBalance), "tBNB");

  const jurorWallets = getOrCreateJurors().map((k) => new ethers.Wallet(k, provider));
  const jurors = await Promise.all(jurorWallets.map((w) => w.getAddress()));
  console.log("Jurors:         ", jurors.join(", "));

  // Needed: 3 x JUROR_FUNDING + admin gas + createDispute fee + buffer
  const needed = JUROR_FUNDING * BigInt(jurors.length) + ethers.parseEther("0.0005");
  if (adminBalance < needed) {
    throw new Error(
      `Admin ${admin} balance ${ethers.formatEther(adminBalance)} tBNB is below the ~${ethers.formatEther(needed)} tBNB needed. ` +
        `Fund ${admin} with tBNB (BNB testnet faucet), then re-run.`
    );
  }

  for (let i = 0; i < jurors.length; i++) {
    const bal = await provider.getBalance(jurors[i]);
    if (bal < ethers.parseEther("0.0015")) {
      const tx = await adminWallet.sendTransaction({ to: jurors[i], value: JUROR_FUNDING });
      await tx.wait();
      console.log(`Funded juror ${i} (${jurors[i]}) with ${ethers.formatEther(JUROR_FUNDING)} tBNB (tx ${tx.hash})`);
    }
  }

  // ------------------------------------------------------------ createDispute
  const now = (await provider.getBlock("latest")).timestamp;
  const deadline = now + 3600;
  const dealId = ethers.id(`synq-deal-${Date.now()}`);
  console.log("\n[1/6] createDispute (admin) ...");
  const createTx = await voting.createDispute(dealId, jurors, deadline, QUORUM, { value: CREATE_DISPUTE_FEE });
  const createReceipt = await createTx.wait();
  const created = findEvent(createReceipt, voting, "DisputeCreated");
  if (!created) throw new Error("DisputeCreated event not found");
  const disputeId = created.args.disputeId;
  console.log(`      disputeId=${disputeId} tx=${createTx.hash} gasUsed=${createReceipt.gasUsed}`);

  // ------------------------------------------------------------- votes (x3)
  console.log("\n[2/6] Encrypting and casting 3 votes with the real Primus SDK ...");
  for (let i = 0; i < jurors.length; i++) {
    const signer = jurorWallets[i];
    const userAddress = jurors[i];
    const sdk = new FheTransformSDK({ provider, signer });

    const enc = await sdk.encrypt({
      payloads: { value: JUROR_CHOICES[i], fheType: FheType.ve_uint32 },
      contractAddress: votingAddress,
      userAddress,
    });
    const ev = enc.encryptedValues;
    const inputProof = ev.data ?? enc.inputProof;
    if (!ev.handle || !inputProof) throw new Error("SDK encrypt returned incomplete data");

    const fee = (await sdk.estimateFheFee(votingAddress, "vote", CHAIN_ID)).totalFee;
    console.log(`      juror ${i}: choice=${JUROR_CHOICES[i]} handle=${ev.handle} fee=${ethers.formatEther(fee)} tBNB`);
    const voteTx = await voting.connect(signer).vote(disputeId, { handle: ev.handle, dataType: 0, data: inputProof }, { value: fee });
    const voteReceipt = await voteTx.wait();
    if (!findEvent(voteReceipt, voting, "VoteCast")) throw new Error("VoteCast event not found");
    console.log(`      vote tx=${voteTx.hash} gasUsed=${voteReceipt.gasUsed}`);
  }

  // ------------------------------------------------------------- closeVoting
  console.log("\n[3/6] closeVoting (admin) ...");
  const closeTx = await voting.closeVoting(disputeId);
  const closeReceipt = await closeTx.wait();
  const closed = findEvent(closeReceipt, voting, "VotingClosed");
  const tallyHandles = closed ? closed.args.slice(1, 4) : await voting.getTallyHandles(disputeId);
  console.log(`      tx=${closeTx.hash} tallies=[${tallyHandles.join(", ")}]`);

  // Public-decrypt permission check against the real ACL on 97
  const acl = new ethers.Contract(
    deployment.systemContracts.acl,
    ["function isAllowedForDecryption(bytes32 handle) view returns (bool)"],
    provider
  );
  const publicFlags = await Promise.all(tallyHandles.map((h) => acl.isAllowedForDecryption(h)));
  console.log("      ACL public-decrypt flags:", publicFlags.map(String).join(", "));
  if (!publicFlags.every(Boolean)) throw new Error("ACL does not report tally handles as publicly decryptable");

  // ----------------------------------------------------------- publicDecrypt
  console.log("\n[4/6] publicDecrypt via real SDK (Jazz + KMS) ...");
  const adminSdk = new FheTransformSDK({ provider, signer: adminWallet });
  const dec = await adminSdk.publicDecrypt({ payloads: [...tallyHandles] });
  const values = (Array.isArray(dec.plaintexts) ? dec.plaintexts : [dec.plaintexts]).map((p) => p.value);
  console.log("      plaintexts:", values.map(String).join(", "), "proof bytes:", (dec.decryptionProof.length - 2) / 2);

  const coder = ethers.AbiCoder.defaultAbiCoder();
  const cleartexts = coder.encode(["uint32", "uint32", "uint32"], [values[0], values[1], values[2]]);

  // ----------------------------------------------------------------- finalize
  console.log("\n[5/6] finalize (verify KMS proof on-chain) ...");
  const finTx = await voting.finalize(disputeId, cleartexts, dec.decryptionProof);
  const finReceipt = await finTx.wait();
  const finalized = findEvent(finReceipt, voting, "DisputeFinalized");
  console.log(`      tx=${finTx.hash} gasUsed=${finReceipt.gasUsed}`);

  // ------------------------------------------------------------------ verify
  console.log("\n[6/6] On-chain result ...");
  const outcome = Number(await voting.getOutcome(disputeId));
  const finalTallies = (await voting.getFinalTallies(disputeId)).map((x) => Number(x));
  const summary = {
    chainId: Number(CHAIN_ID),
    contract: votingAddress,
    disputeId: Number(disputeId),
    dealId,
    jurors,
    choices: JUROR_CHOICES,
    tallyHandles: [...tallyHandles],
    tallies: { release: finalTallies[0], refund: finalTallies[1], split: finalTallies[2] },
    outcome,
    outcomeName: OUTCOME_NAMES[outcome],
    txs: {
      createDispute: createTx.hash,
      closeVoting: closeTx.hash,
      finalize: finTx.hash,
    },
    publicDecryptProof: dec.decryptionProof,
    cleartexts,
    timestamp: new Date().toISOString(),
  };
  fs.writeFileSync(RESULT_PATH, JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({ ...summary, publicDecryptProof: `<${summary.publicDecryptProof.length} hex chars>` }, null, 2));
  console.log("\nSaved:", RESULT_PATH);
  if (!finalized) console.log("(note: DisputeFinalized event not found in receipt logs)");
}

main().catch((err) => {
  console.error("\nE2E failed:", err?.message || err);
  if (err?.stack) console.error(err.stack.split("\n").slice(0, 5).join("\n"));
  process.exit(1);
});
