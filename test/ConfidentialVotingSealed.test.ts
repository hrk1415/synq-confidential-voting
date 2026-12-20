import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const Choice = { Release: 0, Refund: 1, Split: 2 } as const;
const Outcome = { None: 0, Release: 1, Refund: 2, Split: 3 } as const;

type Signer = Awaited<ReturnType<typeof ethers.getSigners>>[number];
type Voting = Awaited<ReturnType<typeof deployVoting>>["voting"];

const salt = (label: string) => ethers.id(`salt-${label}`);

async function deployVoting() {
  const [creator, j1, j2, j3, j4, outsider] = await ethers.getSigners();
  const Voting = await ethers.getContractFactory("ConfidentialVotingSealed");
  const voting = await Voting.deploy();
  await voting.waitForDeployment();
  const now = await time.latest();
  const commitDeadline = now + 3600;
  const revealDeadline = commitDeadline + 3600;
  return { voting, creator, j1, j2, j3, j4, outsider, now, commitDeadline, revealDeadline };
}

describe("ConfidentialVotingSealed (commit-reveal)", () => {
  async function create(
    voting: Voting,
    creator: Signer,
    jurors: Signer[],
    quorum: number,
    commitDeadline: number,
    revealDeadline: number
  ) {
    const dealId = ethers.id("synq-deal-1");
    const tx = await voting
      .connect(creator)
      .createDispute(dealId, jurors.map((j) => j.address), commitDeadline, revealDeadline, quorum);
    const receipt = await tx.wait();
    const event = receipt!.logs
      .map((l) => {
        try {
          return voting.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "DisputeCreated");
    return { dealId, disputeId: event!.args.disputeId as bigint, receipt: receipt! };
  }

  async function commitAs(voting: Voting, disputeId: bigint, juror: Signer, choice: number, s: string) {
    const commitment = await voting.computeCommitment(disputeId, juror.address, choice, s);
    return voting.connect(juror).commitVote(disputeId, commitment);
  }

  async function commitAll(voting: Voting, disputeId: bigint, entries: Array<[Signer, number, string]>) {
    for (const [juror, choice, s] of entries) {
      await commitAs(voting, disputeId, juror, choice, s);
    }
  }

  async function revealAll(voting: Voting, disputeId: bigint, entries: Array<[Signer, number, string]>) {
    for (const [juror, choice, s] of entries) {
      await voting.connect(juror).revealVote(disputeId, choice, s);
    }
  }

  describe("createDispute", () => {
    it("creates a dispute with jury, deadlines and quorum; exposes views", async () => {
      const { voting, creator, j1, j2, j3, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2, j3], 2, commitDeadline, revealDeadline);

      expect(disputeId).to.equal(0n);
      expect(await voting.disputeCount()).to.equal(1n);
      const d = await voting.getDispute(disputeId);
      expect(d.creator).to.equal(creator.address);
      expect(d.commitDeadline).to.equal(BigInt(commitDeadline));
      expect(d.revealDeadline).to.equal(BigInt(revealDeadline));
      expect(d.quorum).to.equal(2n);
      expect(d.commitCount).to.equal(0n);
      expect(d.revealCount).to.equal(0n);
      expect(d.finalized).to.equal(false);
      expect(d.cancelled).to.equal(false);
      expect(await voting.getJurors(disputeId)).to.deep.equal([j1.address, j2.address, j3.address]);
      expect(await voting.isJuror(disputeId, j2.address)).to.equal(true);
      expect(await voting.isJuror(disputeId, creator.address)).to.equal(false);
    });

    it("rejects invalid jurors, quorum and deadlines", async () => {
      const { voting, creator, j1, j2, commitDeadline, revealDeadline, now } = await deployVoting();
      const deal = ethers.id("deal");
      const bad = (jurors: string[], q: number, c: number, r: number) =>
        voting.connect(creator).createDispute(deal, jurors, c, r, q);

      await expect(bad([], 0, commitDeadline, revealDeadline)).to.be.revertedWithCustomError(voting, "InvalidJurors");
      await expect(bad([j1.address, j2.address], 0, commitDeadline, revealDeadline)).to.be.revertedWithCustomError(
        voting,
        "InvalidQuorum"
      );
      await expect(bad([j1.address, j2.address], 3, commitDeadline, revealDeadline)).to.be.revertedWithCustomError(
        voting,
        "InvalidQuorum"
      );
      await expect(bad([j1.address, j1.address], 1, commitDeadline, revealDeadline)).to.be.revertedWithCustomError(
        voting,
        "InvalidJurors"
      );
      await expect(
        bad([ethers.ZeroAddress, j2.address], 1, commitDeadline, revealDeadline)
      ).to.be.revertedWithCustomError(voting, "InvalidJurors");
      await expect(bad([j1.address], 1, now - 1, revealDeadline)).to.be.revertedWithCustomError(
        voting,
        "InvalidDeadlines"
      );
      await expect(bad([j1.address], 1, commitDeadline, commitDeadline)).to.be.revertedWithCustomError(
        voting,
        "InvalidDeadlines"
      );
    });
  });

  describe("commit phase", () => {
    it("accepts a sealed commitment from a juror and hides the choice", async () => {
      const { voting, creator, j1, j2, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2], 2, commitDeadline, revealDeadline);
      const s = salt("j1");
      const commitment = await voting.computeCommitment(disputeId, j1.address, Choice.Refund, s);

      await expect(voting.connect(j1).commitVote(disputeId, commitment))
        .to.emit(voting, "CommitmentSubmitted")
        .withArgs(disputeId, j1.address, commitment);

      const ballot = await voting.getBallot(disputeId, j1.address);
      expect(ballot.commitment).to.equal(commitment);
      expect(ballot.committed).to.equal(true);
      expect(ballot.revealed).to.equal(false);
      expect(ballot.choice).to.equal(0n); // not stored until reveal
      expect((await voting.getDispute(disputeId)).commitCount).to.equal(1n);
    });

    it("rejects non-jurors, zero commitments, duplicates and late commits", async () => {
      const { voting, creator, j1, j2, outsider, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2], 1, commitDeadline, revealDeadline);
      const s = salt("j1");
      const commitment = await voting.computeCommitment(disputeId, j1.address, Choice.Release, s);

      await expect(voting.connect(outsider).commitVote(disputeId, commitment)).to.be.revertedWithCustomError(
        voting,
        "NotJuror"
      );
      await expect(voting.connect(j1).commitVote(disputeId, ethers.ZeroHash)).to.be.revertedWithCustomError(
        voting,
        "ZeroCommitment"
      );

      await voting.connect(j1).commitVote(disputeId, commitment);
      await expect(voting.connect(j1).commitVote(disputeId, commitment)).to.be.revertedWithCustomError(
        voting,
        "AlreadyCommitted"
      );

      await time.increaseTo(commitDeadline);
      const late = await voting.computeCommitment(disputeId, j2.address, Choice.Split, salt("j2"));
      await expect(voting.connect(j2).commitVote(disputeId, late)).to.be.revertedWithCustomError(
        voting,
        "CommitPhaseOver"
      );
    });
  });

  describe("reveal phase", () => {
    it("rejects reveals before the commit deadline", async () => {
      const { voting, creator, j1, j2, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2], 1, commitDeadline, revealDeadline);
      const s = salt("j1");
      await commitAs(voting, disputeId, j1, Choice.Refund, s);
      await expect(voting.connect(j1).revealVote(disputeId, Choice.Refund, s)).to.be.revertedWithCustomError(
        voting,
        "NotRevealPhase"
      );
    });

    it("verifies the commitment, tallies valid reveals, and rejects bad reveals", async () => {
      const { voting, creator, j1, j2, outsider, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2], 1, commitDeadline, revealDeadline);
      const s1 = salt("j1");
      await commitAs(voting, disputeId, j1, Choice.Refund, s1);
      await time.increaseTo(commitDeadline);

      await expect(voting.connect(outsider).revealVote(disputeId, Choice.Refund, s1)).to.be.revertedWithCustomError(
        voting,
        "NoCommitment"
      );
      await expect(voting.connect(j1).revealVote(disputeId, 3, s1)).to.be.revertedWithCustomError(
        voting,
        "InvalidChoice"
      );
      await expect(voting.connect(j1).revealVote(disputeId, Choice.Release, s1)).to.be.revertedWithCustomError(
        voting,
        "InvalidReveal"
      );

      const tx = await voting.connect(j1).revealVote(disputeId, Choice.Refund, s1);
      await expect(tx).to.emit(voting, "VoteRevealed").withArgs(disputeId, j1.address, Choice.Refund);
      const ballot = await voting.getBallot(disputeId, j1.address);
      expect(ballot.revealed).to.equal(true);
      expect(ballot.choice).to.equal(1n);
      const d = await voting.getDispute(disputeId);
      expect(d.revealCount).to.equal(1n);
      expect(d.refundVotes).to.equal(1n);
      expect(d.releaseVotes).to.equal(0n);
      expect(d.splitVotes).to.equal(0n);

      await expect(voting.connect(j1).revealVote(disputeId, Choice.Refund, s1)).to.be.revertedWithCustomError(
        voting,
        "AlreadyRevealed"
      );
    });

    it("rejects reveals after the reveal deadline", async () => {
      const { voting, creator, j1, j2, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2], 1, commitDeadline, revealDeadline);
      const s = salt("j1");
      await commitAs(voting, disputeId, j1, Choice.Refund, s);
      await time.increaseTo(revealDeadline + 1);
      await expect(voting.connect(j1).revealVote(disputeId, Choice.Refund, s)).to.be.revertedWithCustomError(
        voting,
        "NotRevealPhase"
      );
    });
  });

  describe("finalize", () => {
    it("records RefundClient on strict plurality (1,1,0)", async () => {
      const { voting, creator, j1, j2, j3, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2, j3], 2, commitDeadline, revealDeadline);
      const entries: Array<[Signer, number, string]> = [
        [j1, Choice.Refund, salt("j1")],
        [j2, Choice.Refund, salt("j2")],
        [j3, Choice.Release, salt("j3")],
      ];
      await commitAll(voting, disputeId, entries);
      await time.increaseTo(commitDeadline);
      await revealAll(voting, disputeId, entries);

      // Quorum is reached, but finalize is only allowed after the reveal deadline.
      await expect(voting.connect(creator).finalize(disputeId)).to.be.revertedWithCustomError(
        voting,
        "NotFinalizable"
      );

      await time.increaseTo(revealDeadline + 1);
      const tx = await voting.connect(creator).finalize(disputeId);
      await expect(tx).to.emit(voting, "DisputeFinalized").withArgs(disputeId, Outcome.Refund, 1, 2, 0);

      const d = await voting.getDispute(disputeId);
      expect(d.finalized).to.equal(true);
      expect(d.cancelled).to.equal(false);
      expect(d.outcome).to.equal(Outcome.Refund);
      expect(d.releaseVotes).to.equal(1n);
      expect(d.refundVotes).to.equal(2n);
      expect(d.splitVotes).to.equal(0n);

      await expect(voting.connect(creator).finalize(disputeId)).to.be.revertedWithCustomError(
        voting,
        "AlreadyFinalized"
      );
    });

    it("records ReleaseToFreelancer on strict plurality (0,2,0)", async () => {
      const { voting, creator, j1, j2, j3, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2, j3], 2, commitDeadline, revealDeadline);
      const entries: Array<[Signer, number, string]> = [
        [j1, Choice.Release, salt("j1")],
        [j2, Choice.Split, salt("j2")],
        [j3, Choice.Release, salt("j3")],
      ];
      await commitAll(voting, disputeId, entries);
      await time.increaseTo(commitDeadline);
      await revealAll(voting, disputeId, entries);
      await time.increaseTo(revealDeadline + 1);
      await expect(voting.connect(creator).finalize(disputeId))
        .to.emit(voting, "DisputeFinalized")
        .withArgs(disputeId, Outcome.Release, 2, 0, 1);
      expect((await voting.getDispute(disputeId)).outcome).to.equal(Outcome.Release);
    });

    it("records Split on a tie (0,1,2)", async () => {
      const { voting, creator, j1, j2, j3, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2, j3], 2, commitDeadline, revealDeadline);
      const entries: Array<[Signer, number, string]> = [
        [j1, Choice.Release, salt("j1")],
        [j2, Choice.Refund, salt("j2")],
        [j3, Choice.Split, salt("j3")],
      ];
      await commitAll(voting, disputeId, entries);
      await time.increaseTo(commitDeadline);
      await revealAll(voting, disputeId, entries);
      await time.increaseTo(revealDeadline + 1);
      await expect(voting.connect(creator).finalize(disputeId))
        .to.emit(voting, "DisputeFinalized")
        .withArgs(disputeId, Outcome.Split, 1, 1, 1);
      expect((await voting.getDispute(disputeId)).outcome).to.equal(Outcome.Split);
    });

    it("also yields Split for a two-way tie (0,0,1,1)", async () => {
      const { voting, creator, j1, j2, j3, j4, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(
        voting,
        creator,
        [j1, j2, j3, j4],
        2,
        commitDeadline,
        revealDeadline
      );
      const entries: Array<[Signer, number, string]> = [
        [j1, Choice.Release, salt("j1")],
        [j2, Choice.Release, salt("j2")],
        [j3, Choice.Refund, salt("j3")],
        [j4, Choice.Refund, salt("j4")],
      ];
      await commitAll(voting, disputeId, entries);
      await time.increaseTo(commitDeadline);
      await revealAll(voting, disputeId, entries);
      await time.increaseTo(revealDeadline + 1);
      await expect(voting.connect(creator).finalize(disputeId))
        .to.emit(voting, "DisputeFinalized")
        .withArgs(disputeId, Outcome.Split, 2, 2, 0);
    });
  });

  describe("quorum & cancel", () => {
    it("reverts finalize when quorum is not met and lets only the creator cancel", async () => {
      const { voting, creator, j1, j2, j3, outsider, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2, j3], 3, commitDeadline, revealDeadline);
      const s1 = salt("j1");
      await commitAs(voting, disputeId, j1, Choice.Refund, s1);
      await time.increaseTo(commitDeadline);
      await voting.connect(j1).revealVote(disputeId, Choice.Refund, s1);
      await time.increaseTo(revealDeadline + 1);

      await expect(voting.connect(creator).finalize(disputeId)).to.be.revertedWithCustomError(voting, "QuorumNotMet");
      await expect(voting.connect(outsider).cancelDispute(disputeId)).to.be.revertedWithCustomError(voting, "NotCreator");
      await expect(voting.connect(creator).cancelDispute(disputeId))
        .to.emit(voting, "DisputeCancelled")
        .withArgs(disputeId);

      const d = await voting.getDispute(disputeId);
      expect(d.cancelled).to.equal(true);
      expect(d.finalized).to.equal(false);
      expect(d.outcome).to.equal(Outcome.None);
      await expect(voting.connect(creator).finalize(disputeId)).to.be.revertedWithCustomError(
        voting,
        "AlreadyFinalized"
      );
    });

    it("does not allow cancelling once quorum is reached", async () => {
      const { voting, creator, j1, j2, commitDeadline, revealDeadline } = await deployVoting();
      const { disputeId } = await create(voting, creator, [j1, j2], 2, commitDeadline, revealDeadline);
      await commitAll(voting, disputeId, [
        [j1, Choice.Release, salt("j1")],
        [j2, Choice.Release, salt("j2")],
      ]);
      await time.increaseTo(commitDeadline);
      await revealAll(voting, disputeId, [
        [j1, Choice.Release, salt("j1")],
        [j2, Choice.Release, salt("j2")],
      ]);
      await time.increaseTo(revealDeadline + 1);
      await expect(voting.connect(creator).cancelDispute(disputeId)).to.be.revertedWithCustomError(
        voting,
        "QuorumReached"
      );
    });
  });

  describe("view helpers", () => {
    it("reverts getters for unknown disputes and matches off-chain commitments", async () => {
      const { voting, j1 } = await deployVoting();
      await expect(voting.getDispute(0)).to.be.revertedWithCustomError(voting, "DisputeNotFound");
      await expect(voting.getJurors(0)).to.be.revertedWithCustomError(voting, "DisputeNotFound");

      const s = salt("det");
      const onchain = await voting.computeCommitment(7n, j1.address, 2, s);
      const offchain = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["uint256", "address", "uint8", "bytes32"],
          [7n, j1.address, 2, s]
        )
      );
      expect(onchain).to.equal(offchain);
    });
  });
});
