import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { keccak256, toUtf8Bytes } from "ethers";
import { decryptMockCiphertext, encryptVoteInput, publicDecryptTallies } from "../test/helpers";

/**
 * End-to-end demo on the in-process Hardhat network:
 *   deploy -> create dispute -> encrypt votes -> vote -> ACL check -> close
 *   -> public decrypt (KMS) -> finalize with on-chain proof verification
 *
 * Run with:  npm run demo   (or: npx hardhat run scripts/demo.ts)
 */
async function main() {
  const ENCRYPTION_KEY = keccak256(toUtf8Bytes("synq-poc-mock-encryption-key"));
  const DEAL_ID = keccak256(toUtf8Bytes("synq-deal-2026-001"));

  const signers = await ethers.getSigners();
  const admin = signers[0];
  const jurors = signers.slice(1, 6); // 5-juror panel (quorum 3)
  const kmsSigner = signers[8]; // simulates Primus' KMS decryption signer
  const outsider = signers[9]; // random observer / keeper

  const line = (title: string) => console.log(`\n=== ${title} ===`);

  line("1. Deploy local mock FHE system + ConfidentialVoting");
  const FHEVM = await ethers.getContractFactory("MockFHEVM");
  const fhevm = await FHEVM.deploy(ENCRYPTION_KEY, kmsSigner.address);
  await fhevm.waitForDeployment();
  const fhevmAddress = await fhevm.getAddress();

  const Voting = await ethers.getContractFactory("ConfidentialVoting");
  const voting = await Voting.deploy(fhevmAddress, admin.address);
  await voting.waitForDeployment();
  const votingAddress = await voting.getAddress();

  console.log("MockFHEVM        :", fhevmAddress);
  console.log("ConfidentialVoting:", votingAddress);
  console.log("Admin (Synq)     :", admin.address);
  console.log("Jurors           :", jurors.map((j) => j.address).join(", "));
  console.log("KMS signer (mock):", kmsSigner.address);

  line("2. Synq opens a dispute vote (whitelist + quorum + deadline)");
  const deadline = (await time.latest()) + 3600;
  const addrs = jurors.map((j) => j.address);
  await (await voting.connect(admin).createDispute(DEAL_ID, addrs, deadline, 3)).wait();
  const disputeId = (await voting.disputeCount()) - 1n;
  const initialHandles = [...(await voting.getTallyHandles(disputeId))];
  console.log("Dispute id       :", disputeId.toString());
  console.log("Deal id          :", DEAL_ID);
  console.log("Quorum           : 3 of 5 jurors");
  console.log("Initial tallies  :", initialHandles);

  line("3. Jurors encrypt choices off-chain and submit ciphertext only");
  // Choices: juror1 -> 0 (ReleaseToFreelancer), juror2 -> 0, juror3 -> 1 (RefundClient),
  //          juror4 -> 2 (Split), juror5 abstains.
  const choices = [0, 0, 1, 2];
  for (let i = 0; i < choices.length; i++) {
    const juror = jurors[i];
    const jurorAddr = await juror.getAddress();
    const payload = await encryptVoteInput(choices[i], jurorAddr, fhevmAddress, ENCRYPTION_KEY);
    const tx = await voting.connect(juror).vote(disputeId, payload);
    await tx.wait();

    const plainWord = "0".repeat(63) + choices[i].toString(16);
    const leaked = choices[i] === 0 ? false : tx.data.toLowerCase().includes(plainWord);
    console.log(
      `Juror ${i + 1} votes ${choices[i]} -> ciphertext data ${payload.data.slice(0, 22)}... ` +
        `| plaintext in tx calldata? ${leaked ? "YES (BUG)" : "no"}`
    );
    if (i === 0) {
      console.log(
        "  (local check only - mock ciphertext decrypts to:",
        decryptMockCiphertext(payload.data, ENCRYPTION_KEY) + ")"
      );
    }
  }

  const liveHandles = [...(await voting.getTallyHandles(disputeId))];
  console.log("Live tally handles (changed after every FHE op):", liveHandles);

  line("4. ACL check: nobody except the contract can decrypt the live tallies");
  try {
    await fhevm.connect(jurors[0]).userDecrypt.staticCall(liveHandles[0]);
    console.log("UNEXPECTED: juror could decrypt the tally before close");
  } catch {
    console.log("Juror userDecrypt before close -> REJECTED by ACL (expected)");
  }
  try {
    await fhevm.connect(outsider).publicCleartexts(liveHandles);
    console.log("UNEXPECTED: public decrypt worked before close");
  } catch {
    console.log("Public decrypt before close    -> REJECTED (expected)");
  }
  console.log(
    "Contract has Persistent 'use' right:",
    await fhevm.isAllowed(liveHandles[0], votingAddress),
    "| Contract has 'decrypt' right:",
    await fhevm.canDecrypt(liveHandles[0], votingAddress)
  );

  line("5. Deadline passes -> anyone can close voting");
  await time.increaseTo(deadline);
  const closeTx = await voting.connect(outsider).closeVoting(disputeId);
  await closeTx.wait();
  console.log("Closed by outsider:", outsider.address);
  console.log("Handles unchanged :", [...(await voting.getTallyHandles(disputeId))]);
  console.log("Publicly decryptable now:", await fhevm.isPubliclyDecryptable(liveHandles[0]));

  line("6. Off-chain KMS public decrypt -> cleartexts + decryptionProof");
  const { cleartexts, proof, tallies } = await publicDecryptTallies(fhevm, kmsSigner, liveHandles);
  console.log("Tallies [release, refund, split]:", tallies);
  console.log(
    "cleartexts bytes:",
    (cleartexts.length - 2) / 2,
    "| proof bytes:",
    (proof.length - 2) / 2
  );

  line("7. Finalize on-chain: verify KMS proof and record outcome");
  // First show a tampered submission is rejected:
  try {
    const tampered = cleartexts.slice(0, -2) + "05"; // corrupt last byte of split tally
    await voting.connect(outsider).finalize.staticCall(disputeId, tampered, proof);
    console.log("UNEXPECTED: tampered cleartexts accepted");
  } catch {
    console.log("Tampered cleartexts + valid proof -> REJECTED (expected)");
  }

  const finTx = await voting.connect(outsider).finalize(disputeId, cleartexts, proof);
  await finTx.wait();
  const d = await voting.getDispute(disputeId);
  const outcomeNames = ["None", "ReleaseToFreelancer", "RefundClient", "Split"];
  console.log("Status           :", ["Open", "Closed", "Finalized"][Number(d.status)]);
  console.log("Outcome          :", outcomeNames[Number(d.outcome)]);
  console.log("Final tallies    :", [...(await voting.getFinalTallies(disputeId))].map(String));

  line("8. Replay attempt after finalization");
  try {
    await voting.connect(outsider).finalize.staticCall(disputeId, cleartexts, proof);
    console.log("UNEXPECTED: replay accepted");
  } catch {
    console.log("Replay finalize  -> REJECTED (AlreadyFinalized)");
  }

  console.log(
    "\nDone. This demo uses a LOCAL MOCK FHE backend (not secure FHE). " +
      "See README.md for what maps to real Primus FHETransform and what does not."
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
