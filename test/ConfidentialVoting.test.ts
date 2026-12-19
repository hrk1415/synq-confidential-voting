import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { getBytes, hexlify, keccak256, randomBytes, toUtf8Bytes, ZeroHash } from "ethers";
import {
  abi,
  decryptMockCiphertext,
  encryptVoteInput,
  publicDecryptTallies,
} from "./helpers";

const ENCRYPTION_KEY = keccak256(toUtf8Bytes("synq-poc-mock-encryption-key"));
const DEAL_ID = keccak256(toUtf8Bytes("synq-deal-2026-001"));
const ONE_HOUR = 60 * 60;

describe("ConfidentialVoting (encrypted dispute voting + ACL)", function () {
  let fhevm: any;
  let voting: any;
  let admin: any;
  let kmsSigner: any;
  let jurors: any[];
  let outsider: any;
  let deadline: number;

  async function encryptFor(juror: any, value: number) {
    return encryptVoteInput(value, await juror.getAddress(), await fhevm.getAddress(), ENCRYPTION_KEY);
  }

  async function createDispute(jurorList: any[], quorum: bigint, deadlineOverride?: number): Promise<bigint> {
    const addrs = await Promise.all(jurorList.map((j) => j.getAddress()));
    const tx = await voting
      .connect(admin)
      .createDispute(DEAL_ID, addrs, deadlineOverride ?? deadline, quorum);
    await tx.wait();
    return (await voting.disputeCount()) - 1n;
  }

  async function castVote(disputeId: bigint, juror: any, value: number) {
    const payload = await encryptFor(juror, value);
    const tx = await voting.connect(juror).vote(disputeId, payload);
    await tx.wait();
    return tx;
  }

  beforeEach(async () => {
    const signers = await ethers.getSigners();
    // signers[0] = deployer/admin, [1..7] = jurors pool, [8] = KMS signer, [9] = outsider
    [admin] = signers;
    jurors = signers.slice(1, 8);
    const kms = signers[8];
    outsider = signers[9];

    const FHEVM = await ethers.getContractFactory("MockFHEVM");
    fhevm = await FHEVM.deploy(ENCRYPTION_KEY, kms.address);
    await fhevm.waitForDeployment();

    const Voting = await ethers.getContractFactory("ConfidentialVoting");
    voting = await Voting.deploy(await fhevm.getAddress(), admin.address);
    await voting.waitForDeployment();

    kmsSigner = kms;
    deadline = (await time.latest()) + ONE_HOUR;
  });

  // -------------------------------------------------------------------
  // Dispute creation & configuration
  // -------------------------------------------------------------------

  describe("createDispute", function () {
    it("creates a dispute with whitelisted jurors and encrypted zero tallies", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      const d = await voting.getDispute(id);

      expect(d.dealId).to.equal(DEAL_ID);
      expect(d.deadline).to.equal(BigInt(deadline));
      expect(d.quorum).to.equal(2n);
      expect(d.voteCount).to.equal(0n);
      expect(d.status).to.equal(0n); // Status.Open
      expect(d.outcome).to.equal(0n); // Outcome.None

      for (const j of jurors.slice(0, 3)) {
        expect(await voting.isJuror(id, j.address)).to.equal(true);
      }
      expect(await voting.isJuror(id, outsider.address)).to.equal(false);

      const handles = [...(await voting.getTallyHandles(id))];
      expect(new Set(handles).size).to.equal(3);
      for (const h of handles) {
        expect(h).to.not.equal(ZeroHash);
        // The voting contract can USE the tally handle (Persistent) ...
        expect(await fhevm.isAllowed(h, await voting.getAddress())).to.equal(true);
        // ... but "use" is NOT "decrypt": even the contract has no decrypt right.
        expect(await fhevm.canDecrypt(h, await voting.getAddress())).to.equal(false);
        // Jurors and outsiders have neither right.
        expect(await fhevm.isAllowed(h, jurors[0].address)).to.equal(false);
        expect(await fhevm.canDecrypt(h, jurors[0].address)).to.equal(false);
        expect(await fhevm.isPubliclyDecryptable(h)).to.equal(false);
      }
    });

    it("validates admin, deadline, jurors and quorum", async function () {
      const addrs = await Promise.all(jurors.slice(0, 3).map((j) => j.getAddress()));
      const now = await time.latest();

      await expect(voting.connect(outsider).createDispute(DEAL_ID, addrs, deadline, 2n))
        .to.be.revertedWithCustomError(voting, "NotAdmin");

      await expect(voting.connect(admin).createDispute(DEAL_ID, addrs, now, 2n))
        .to.be.revertedWithCustomError(voting, "InvalidDeadline");

      await expect(voting.connect(admin).createDispute(DEAL_ID, [], deadline, 1n))
        .to.be.revertedWithCustomError(voting, "InvalidQuorum");

      await expect(voting.connect(admin).createDispute(DEAL_ID, addrs, deadline, 0n))
        .to.be.revertedWithCustomError(voting, "InvalidQuorum");

      await expect(voting.connect(admin).createDispute(DEAL_ID, addrs, deadline, 4n))
        .to.be.revertedWithCustomError(voting, "InvalidQuorum");

      await expect(voting.connect(admin).createDispute(DEAL_ID, [addrs[0], addrs[0]], deadline, 1n))
        .to.be.revertedWithCustomError(voting, "DuplicateJuror");

      await expect(voting.connect(admin).createDispute(DEAL_ID, [ethers.ZeroAddress, addrs[1]], deadline, 1n))
        .to.be.revertedWithCustomError(voting, "ZeroJuror");

      await expect(voting.getDispute(0n)).to.be.revertedWithCustomError(voting, "InvalidDispute");
    });
  });

  // -------------------------------------------------------------------
  // Voting & privacy
  // -------------------------------------------------------------------

  describe("vote", function () {
    it("accepts an encrypted vote without exposing the choice in calldata", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      const handlesBefore = [...(await voting.getTallyHandles(id))];

      const payload = await encryptFor(jurors[0], 2); // OPTION_SPLIT
      // Sanity: the payload really encrypts the choice 2 (nonce-based ciphertext).
      expect(payload.handle).to.not.equal(ZeroHash);
      expect(decryptMockCiphertext(payload.data, ENCRYPTION_KEY)).to.equal(2);

      const tx = await voting.connect(jurors[0]).vote(id, payload);
      await expect(tx).to.emit(voting, "VoteCast").withArgs(id, jurors[0].address);

      // The plaintext choice (ABI word for uint32(2)) must NOT appear in calldata.
      const paddedTwo = "0".repeat(63) + "2";
      expect(tx.data.toLowerCase()).to.not.contain(paddedTwo);
      // ... and neither does the encrypted payload contain the plaintext word.
      expect(payload.data.toLowerCase()).to.not.contain(paddedTwo);

      // Tally handles moved to fresh handles (new FHE results).
      const handlesAfter = [...(await voting.getTallyHandles(id))];
      for (let i = 0; i < 3; i++) {
        expect(handlesAfter[i]).to.not.equal(handlesBefore[i]);
      }

      expect(await voting.hasVoted(id, jurors[0].address)).to.equal(true);
      expect((await voting.getDispute(id)).voteCount).to.equal(1n);
    });

    it("enforces whitelist, one vote per juror and the voting window", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);

      // Outsider is not a juror.
      const outsiderPayload = await encryptFor(outsider, 0);
      await expect(voting.connect(outsider).vote(id, outsiderPayload))
        .to.be.revertedWithCustomError(voting, "NotJuror");

      // First vote ok, second vote from same juror reverts.
      await castVote(id, jurors[0], 0);
      const again = await encryptFor(jurors[0], 1);
      await expect(voting.connect(jurors[0]).vote(id, again))
        .to.be.revertedWithCustomError(voting, "AlreadyVoted");

      // After the deadline voting reverts with VotingEnded.
      await time.increaseTo(deadline);
      const late = await encryptFor(jurors[1], 1);
      await expect(voting.connect(jurors[1]).vote(id, late))
        .to.be.revertedWithCustomError(voting, "VotingEnded");

      // After the deadline anyone can close; voting is then closed for good.
      await voting.connect(outsider).closeVoting(id);
      const afterClose = await encryptFor(jurors[1], 1);
      await expect(voting.connect(jurors[1]).vote(id, afterClose))
        .to.be.revertedWithCustomError(voting, "AlreadyClosed");
    });

    it("does not carry ACL permissions over to new tally handles", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      const oldHandles = [...(await voting.getTallyHandles(id))];

      await castVote(id, jurors[0], 0);
      const newHandles = [...(await voting.getTallyHandles(id))];

      for (let i = 0; i < 3; i++) {
        expect(newHandles[i]).to.not.equal(oldHandles[i]);
        // New handles start with zero rights for the juror, even though they voted.
        expect(await fhevm.isAllowed(newHandles[i], jurors[0].address)).to.equal(false);
        expect(await fhevm.canDecrypt(newHandles[i], jurors[0].address)).to.equal(false);
        // Only the voting contract keeps the use right.
        expect(await fhevm.isAllowed(newHandles[i], await voting.getAddress())).to.equal(true);
      }
    });

    it("binds encrypted input to its sender, rejects tampering, and consumes it once", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      const payload = await encryptFor(jurors[0], 0);
      const [nonce] = abi.decode(["bytes32", "bytes32"], payload.data);

      // Another juror cannot reuse juror[0]'s ciphertext.
      await expect(voting.connect(jurors[1]).vote(id, payload))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__InvalidInputProof");

      // A tampered ciphertext no longer matches its handle.
      const tampered = {
        handle: payload.handle,
        dataType: payload.dataType,
        data: abi.encode(["bytes32", "bytes32"], [nonce, hexlify(randomBytes(32))]),
      };
      await expect(voting.connect(jurors[0]).vote(id, tampered))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__InvalidInputProof");

      // Original payload works exactly once.
      await voting.connect(jurors[0]).vote(id, payload);

      // The verified input handle is consumed at the FHEVM level (no replay anywhere).
      await expect(
        fhevm.connect(jurors[0]).verifyInputUint32(payload.handle, jurors[0].address, payload.data)
      ).to.be.revertedWithCustomError(fhevm, "MockFHE__InputAlreadyConsumed");
    });

    it("treats out-of-range encrypted choices as abstentions (no tally corruption, no quorum credit)", async function () {
      // Quorum 1: one valid vote + one malformed choice (7).
      const id = await createDispute(jurors.slice(0, 3), 1n);
      await castVote(id, jurors[0], 0);
      await castVote(id, jurors[1], 7);

      await voting.connect(admin).closeVoting(id); // admin may close early
      const handles = [...(await voting.getTallyHandles(id))];
      const { cleartexts, proof, tallies } = await publicDecryptTallies(fhevm, kmsSigner, handles);
      expect(tallies).to.deep.equal([1, 0, 0]);

      const d = await voting.getDispute(id);
      expect(d.voteCount).to.equal(2n); // both votes cast ...
      expect(d.status).to.equal(1n); // Closed

      // ... but only 1 valid vote counts towards quorum (1).
      await voting.connect(outsider).finalize(id, cleartexts, proof);
      expect(await voting.getOutcome(id)).to.equal(1n); // ReleaseToFreelancer

      // Quorum 2 with only malformed ballots: valid votes = 0 -> cannot finalize.
      const id2 = await createDispute(jurors.slice(0, 3), 2n);
      await castVote(id2, jurors[0], 9);
      await castVote(id2, jurors[1], 100);
      await voting.connect(admin).closeVoting(id2);
      const handles2 = [...(await voting.getTallyHandles(id2))];
      const dec2 = await publicDecryptTallies(fhevm, kmsSigner, handles2);
      expect(dec2.tallies).to.deep.equal([0, 0, 0]);
      await expect(voting.connect(outsider).finalize(id2, dec2.cleartexts, dec2.proof))
        .to.be.revertedWithCustomError(voting, "QuorumNotMet");
    });
  });

  // -------------------------------------------------------------------
  // ACL & decryption
  // -------------------------------------------------------------------

  describe("ACL and decryption", function () {
    it("keeps tallies private before close: no decrypt right for jurors or outsiders, no self-granted ACL", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      await castVote(id, jurors[0], 0);
      await castVote(id, jurors[1], 1);
      const handles = [...(await voting.getTallyHandles(id))];

      for (const h of handles) {
        expect(await fhevm.isAllowed(h, jurors[0].address)).to.equal(false);
        expect(await fhevm.isAllowed(h, outsider.address)).to.equal(false);
        expect(await fhevm.canDecrypt(h, jurors[0].address)).to.equal(false);
        expect(await fhevm.canDecrypt(h, outsider.address)).to.equal(false);
        expect(await fhevm.isPubliclyDecryptable(h)).to.equal(false);
      }

      // Off-chain user decryption is refused by the "KMS".
      await expect(fhevm.connect(jurors[0]).userDecrypt(handles[0]))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__NotAllowed");
      await expect(fhevm.connect(outsider).userDecrypt(handles[1]))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__NotAllowed");

      // Public decryption is refused for non-public handles.
      await expect(fhevm.publicCleartexts(handles))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__NotPubliclyDecryptable");

      // ACL ownership: a juror cannot grant themselves access to the contract's handles.
      await expect(
        fhevm.connect(jurors[0]).accessPolicy(handles[0], jurors[0].address, 2)
      ).to.be.revertedWithCustomError(fhevm, "MockFHE__NotHandleOwner");
      await expect(
        fhevm.connect(jurors[0]).makePubliclyDecryptable(handles[0])
      ).to.be.revertedWithCustomError(fhevm, "MockFHE__NotHandleOwner");

      // Early close is reserved for the admin.
      await expect(voting.connect(jurors[0]).closeVoting(id))
        .to.be.revertedWithCustomError(voting, "VotingStillOpen");
    });

    it("closes after the deadline and lets anyone read the tallies, but not individual votes", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      await castVote(id, jurors[0], 0);
      await castVote(id, jurors[1], 0);
      await castVote(id, jurors[2], 2);

      const handlesBefore = [...(await voting.getTallyHandles(id))];
      await time.increaseTo(deadline);

      // Outsider closes voting; emits the current handles.
      const closeTx = await voting.connect(outsider).closeVoting(id);
      await expect(closeTx)
        .to.emit(voting, "VotingClosed")
        .withArgs(id, handlesBefore[0], handlesBefore[1], handlesBefore[2]);

      const d = await voting.getDispute(id);
      expect(d.status).to.equal(1n); // Closed

      // Closing only changes ACL; the handles stay the same.
      expect([...(await voting.getTallyHandles(id))]).to.deep.equal(handlesBefore);

      for (const h of handlesBefore) {
        expect(await fhevm.isPubliclyDecryptable(h)).to.equal(true);
      }

      // Any account (even an outsider / a juror) can now decrypt the AGGREGATE tallies.
      expect(await fhevm.connect(outsider).userDecrypt(handlesBefore[0])).to.equal(2n);
      expect(await fhevm.connect(outsider).userDecrypt(handlesBefore[1])).to.equal(0n);
      expect(await fhevm.connect(outsider).userDecrypt(handlesBefore[2])).to.equal(1n);

      const { cleartexts, proof, tallies } = await publicDecryptTallies(fhevm, kmsSigner, handlesBefore);
      expect(tallies).to.deep.equal([2, 0, 1]);
      await expect(fhevm.checkDecryptionProof(handlesBefore, cleartexts, proof)).to.not.be.reverted;

      // No individual ballot exists on-chain: storage only holds the three aggregate handles.
      const raw = await voting.getDispute(id);
      expect(raw.tallyHandles.length).to.equal(3);
    });

    it("rejects a second close and finalization before close", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      const id2 = await createDispute(jurors.slice(0, 3), 2n);
      await castVote(id, jurors[0], 0);
      await time.increaseTo(deadline);
      await voting.connect(outsider).closeVoting(id);

      await expect(voting.connect(outsider).closeVoting(id))
        .to.be.revertedWithCustomError(voting, "AlreadyClosed");

      // An Open dispute cannot be finalized.
      const dummy = "0x" + "00".repeat(96);
      await expect(voting.connect(outsider).finalize(id2, dummy, "0x"))
        .to.be.revertedWithCustomError(voting, "VotingNotClosed");
    });
  });

  // -------------------------------------------------------------------
  // Finalization: proof verification, outcome, replay protection
  // -------------------------------------------------------------------

  describe("finalize", function () {
    async function setupClosedVote(votes: number[], quorum: bigint = 2n) {
      const id = await createDispute(jurors.slice(0, votes.length), quorum);
      for (let i = 0; i < votes.length; i++) {
        await castVote(id, jurors[i], votes[i]);
      }
      await voting.connect(admin).closeVoting(id);
      const handles = [...(await voting.getTallyHandles(id))];
      const dec = await publicDecryptTallies(fhevm, kmsSigner, handles);
      return { id, handles, ...dec };
    }

    it("verifies the KMS proof on-chain and records the strict plurality winner (release)", async function () {
      const { id, handles, cleartexts, proof, tallies } = await setupClosedVote([0, 0, 1]);
      expect(tallies).to.deep.equal([2, 1, 0]);

      const tx = await voting.connect(outsider).finalize(id, cleartexts, proof);
      await expect(tx).to.emit(voting, "DisputeFinalized").withArgs(id, 1n, 2n, 1n, 0n);

      const d = await voting.getDispute(id);
      expect(d.status).to.equal(2n); // Finalized
      expect(d.outcome).to.equal(1n); // ReleaseToFreelancer
      expect([...(await voting.getFinalTallies(id))]).to.deep.equal([2n, 1n, 0n]);
      expect(await voting.getOutcome(id)).to.equal(1n);
      expect(handles.length).to.equal(3);

      // Once finalized, neither voting nor closing nor finalizing again is possible.
      const latePayload = await encryptFor(outsider, 0);
      await expect(voting.connect(outsider).vote(id, latePayload))
        .to.be.revertedWithCustomError(voting, "AlreadyFinalized");
      await expect(voting.connect(admin).closeVoting(id))
        .to.be.revertedWithCustomError(voting, "AlreadyFinalized");
      await expect(voting.connect(outsider).finalize(id, cleartexts, proof))
        .to.be.revertedWithCustomError(voting, "AlreadyFinalized");
    });

    it("records RefundClient when refund has a strict plurality", async function () {
      const { id, cleartexts, proof } = await setupClosedVote([1, 1, 0]);
      await voting.connect(outsider).finalize(id, cleartexts, proof);
      expect(await voting.getOutcome(id)).to.equal(2n); // RefundClient
      expect([...(await voting.getFinalTallies(id))]).to.deep.equal([1n, 2n, 0n]);
    });

    it("falls back to Split on a tie", async function () {
      const { id, cleartexts, proof, tallies } = await setupClosedVote([0, 1, 2], 3n);
      expect(tallies).to.deep.equal([1, 1, 1]);
      await voting.connect(outsider).finalize(id, cleartexts, proof);
      expect(await voting.getOutcome(id)).to.equal(3n); // Split

      // Also a two-way tie between release and refund -> Split.
      const second = await setupClosedVote([0, 0, 1, 1]);
      expect(second.tallies).to.deep.equal([2, 2, 0]);
      await voting.connect(outsider).finalize(second.id, second.cleartexts, second.proof);
      expect(await voting.getOutcome(second.id)).to.equal(3n);
    });

    it("rejects forged proofs, tampered cleartexts, and replayed finalization", async function () {
      const { id, handles, cleartexts, proof } = await setupClosedVote([0, 0, 1]);

      // (a) Proof signed by someone who is not the KMS signer.
      const forgedDigest = await fhevm.decryptionDigest(handles, cleartexts);
      const forgedProof = await outsider.signMessage(getBytes(forgedDigest));
      await expect(voting.connect(outsider).finalize(id, cleartexts, forgedProof))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__InvalidSignature");

      // (b) Valid proof, but the attacker swaps the cleartexts (claims refund won 3-0).
      const tampered = abi.encode(["uint32", "uint32", "uint32"], [0, 3, 0]);
      await expect(voting.connect(outsider).finalize(id, tampered, proof))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__InvalidSignature");

      // (c) Proof for different handles (e.g. from another dispute) cannot be reused.
      const other = await setupClosedVote([0, 0, 1]);
      await expect(voting.connect(outsider).finalize(id, other.cleartexts, other.proof))
        .to.be.revertedWithCustomError(fhevm, "MockFHE__InvalidSignature");

      // Dispute is still unfinalized after all failed attempts.
      expect((await voting.getDispute(id)).status).to.equal(1n);

      // (d) Honest submission succeeds; replay is blocked by the Finalized flag.
      await voting.connect(outsider).finalize(id, cleartexts, proof);
      await expect(voting.connect(outsider).finalize(id, cleartexts, proof))
        .to.be.revertedWithCustomError(voting, "AlreadyFinalized");
    });

    it("requires quorum of valid votes and blocks early finalization otherwise", async function () {
      const id = await createDispute(jurors.slice(0, 5), 3n);
      await castVote(id, jurors[0], 0);
      await castVote(id, jurors[1], 1);
      await voting.connect(admin).closeVoting(id);

      const handles = [...(await voting.getTallyHandles(id))];
      const { cleartexts, proof, tallies } = await publicDecryptTallies(fhevm, kmsSigner, handles);
      expect(tallies).to.deep.equal([1, 1, 0]);

      await expect(voting.connect(outsider).finalize(id, cleartexts, proof))
        .to.be.revertedWithCustomError(voting, "QuorumNotMet");

      // Still Closed (not Finalized): the dispute could be extended/re-run by governance.
      expect((await voting.getDispute(id)).status).to.equal(1n);
      await expect(voting.getOutcome(id)).to.be.revertedWithCustomError(voting, "VotingNotClosed");
    });

    it("allows admin to close early once all jurors have voted", async function () {
      const id = await createDispute(jurors.slice(0, 3), 2n);
      await castVote(id, jurors[0], 1);
      await castVote(id, jurors[1], 1);
      await castVote(id, jurors[2], 0);

      // Deadline has not passed, but admin can close.
      await voting.connect(admin).closeVoting(id);
      const handles = [...(await voting.getTallyHandles(id))];
      const { cleartexts, proof, tallies } = await publicDecryptTallies(fhevm, kmsSigner, handles);
      expect(tallies).to.deep.equal([1, 2, 0]);

      await voting.connect(outsider).finalize(id, cleartexts, proof);
      expect(await voting.getOutcome(id)).to.equal(2n); // RefundClient
    });
  });
});
