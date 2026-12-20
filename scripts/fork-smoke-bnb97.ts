/**
 * Fork smoke test: runs against a local Hardhat chain that forks live BNB
 * Smart Chain Testnet (97) state, so it talks to the REAL deployed Primus
 * FHEExecutor / ACL / Decryption contracts (no mock contracts involved).
 *
 * What it proves locally (without spending tBNB or needing Jazz):
 *   - ConfidentialVotingPrimus deploys with chainId 97 wiring
 *   - createDispute charges the fee through the real FHEExecutor and
 *     creates encrypted-zero tallies through real trivialEncrypt
 *   - the contract is ACL-allowed to use the tallies; nobody can decrypt
 *     them before close
 *   - closeVoting marks the real ACL handles publicly decryptable
 *   - finalize rejects a forged decryption proof via the real Decryption
 *     contract's verifyPublicDecryptionEIP712KMSSignature
 *
 * The full encrypt -> vote -> publicDecrypt -> finalize flow requires the
 * hosted Jazz service / KMS and a funded 97 key; see scripts/e2e-bnb97.mjs.
 *
 * Run: npx hardhat --config hardhat.fork97.config.ts run scripts/fork-smoke-bnb97.ts
 */
import { ethers } from "hardhat";

const ACL_ADDRESS = "0x73d8e6Aa72DFD64ADcdF388411A6EE3F3CFa98B5";

async function tryTx(label: string, fn: () => Promise<any>) {
  try {
    const tx = await fn();
    const receipt = await tx.wait();
    console.log(`  OK   ${label} (gas ${receipt.gasUsed})`);
    return { ok: true, receipt };
  } catch (e: any) {
    const reason = e?.shortMessage || e?.reason || e?.message || String(e);
    console.log(`  FAIL ${label} -> ${reason}`);
    return { ok: false, error: reason };
  }
}

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  console.log("Forked chainId:", chainId.toString());
  const block = await ethers.provider.getBlockNumber();
  console.log("Forked at block:", block);

  const signers = await ethers.getSigners();
  const [admin, j1, j2, outsider] = signers;

  const Voting = await ethers.getContractFactory("ConfidentialVotingPrimus");
  const voting = await Voting.deploy(admin.address);
  await voting.waitForDeployment();
  const votingAddress = await voting.getAddress();
  console.log("ConfidentialVotingPrimus deployed at:", votingAddress);

  const acl = new ethers.Contract(
    ACL_ADDRESS,
    [
      "function isAllowed(bytes32 handle, address account) view returns (bool)",
      "function isAllowedForDecryption(bytes32 handle) view returns (bool)",
      "function allowForDecryption(bytes32[] handlesList)",
    ],
    ethers.provider
  );

  const latest = await ethers.provider.getBlock("latest");
  const deadline = Number(latest!.timestamp) + 3600;
  const dealId = ethers.id("synq-fork-smoke-deal");

  console.log("\n[1] createDispute with msg.value = 0 (does chargeFee allow 0?)");
  const zeroFee = await tryTx("createDispute(value=0)", () =>
    voting.connect(admin).createDispute(dealId, [j1.address, j2.address], deadline, 2, { value: 0 })
  );

  let disputeId: bigint;
  if (zeroFee.ok) {
    disputeId = 0n;
  } else {
    console.log("\n[1b] createDispute with msg.value = 0.0001 tBNB");
    const feeCreate = ethers.parseEther("0.0001");
    const paid = await tryTx("createDispute(value=0.0001 tBNB)", () =>
      voting.connect(admin).createDispute(dealId, [j1.address, j2.address], deadline, 2, { value: feeCreate })
    );
    if (!paid.ok) throw new Error("createDispute failed even with fee");
    disputeId = await voting.disputeCount() - 1n;
  }

  const dispute = await voting.getDispute(disputeId);
  const handles: string[] = [dispute.tallyHandles[0], dispute.tallyHandles[1], dispute.tallyHandles[2]];
  console.log("\n[2] Dispute state after createDispute");
  console.log("  disputeId:", disputeId.toString());
  console.log("  status:", dispute.status.toString(), "(1=Open)");
  console.log("  tally handles equal (all encrypted zero):", handles[0] === handles[1] && handles[1] === handles[2]);
  console.log("  tally handle[0]:", handles[0]);
  console.log("  ACL isAllowed(handle, voting):", await acl.isAllowed(handles[0], votingAddress));
  console.log("  ACL isAllowedForDecryption(handle):", await acl.isAllowedForDecryption(handles[0]));

  if (!zeroFee.ok) {
    console.log("\n[2b] Did the failed value=0 createDispute leave disputeCount at 0?", (await voting.disputeCount()).toString());
  }

  console.log("\n[3] Non-juror vote attempt (tests real chargeFee + NotJuror guard)");
  const fee = ethers.parseEther("0.000936");
  const fakeHandle = ethers.hexlify(ethers.randomBytes(32));
  const fakeData = "0x1234";
  await tryTx("vote by outsider (fee attached, bogus input)", () =>
    voting
      .connect(outsider)
      .vote(disputeId, { handle: fakeHandle, dataType: 0, data: fakeData }, { value: fee })
  );

  console.log("\n[4] closeVoting by admin (marks handles publicly decryptable via real ACL)");
  const closed = await tryTx("closeVoting", () => voting.connect(admin).closeVoting(disputeId));
  if (!closed.ok) throw new Error("closeVoting failed");
  for (let i = 0; i < 3; i++) {
    console.log(`  ACL isAllowedForDecryption(handle[${i}]):`, await acl.isAllowedForDecryption(handles[i]));
  }

  console.log("\n[5] finalize with forged proof (must revert via real Decryption contract)");
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const forgedCleartexts = coder.encode(["uint32", "uint32", "uint32"], [0, 0, 2]);
  const forgedProof = ethers.concat([
    ethers.toBeHex(1, 32),
    ethers.toBeHex(1, 32),
    ethers.hexlify(ethers.randomBytes(65)),
    "0x",
  ]);
  await tryTx("finalize(forged proof)", () =>
    voting.connect(admin).finalize(disputeId, forgedCleartexts, forgedProof)
  );

  console.log("\nFork smoke test complete. (fork state is ephemeral)");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
