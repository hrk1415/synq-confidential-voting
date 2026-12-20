// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ConfidentialVotingSealed
/// @notice Sealed-bid dispute voting for Synq using a two-phase commit-reveal
///         scheme. Jurors commit to a hash of (disputeId, juror, choice, salt)
///         before the commit deadline; after the deadline, they reveal their
///         choice + salt during the reveal window. Revealed choices are tallied
///         on-chain and the strict-plurality outcome is finalized after the
///         reveal deadline. Ties fall back to Split.
///
///         Choices: 0 = ReleaseToFreelancer, 1 = RefundClient, 2 = Split
///         Outcomes: 0 = None, 1 = ReleaseToFreelancer, 2 = RefundClient, 3 = Split
contract ConfidentialVotingSealed {
    enum Outcome {
        None,
        ReleaseToFreelancer,
        RefundClient,
        Split
    }

    struct Dispute {
        bytes32 dealId;
        address creator;
        uint64 commitDeadline;
        uint64 revealDeadline;
        uint32 quorum;
        uint32 commitCount;
        uint32 revealCount;
        uint32 releaseVotes;
        uint32 refundVotes;
        uint32 splitVotes;
        bool finalized;
        bool cancelled;
        Outcome outcome;
    }

    struct Ballot {
        bytes32 commitment;
        bool committed;
        bool revealed;
        uint8 choice;
    }

    Dispute[] private _disputes;
    mapping(uint256 => address[]) private _jurors;
    mapping(uint256 => mapping(address => bool)) private _isJuror;
    mapping(uint256 => mapping(address => Ballot)) private _ballots;

    event DisputeCreated(
        uint256 indexed disputeId,
        bytes32 indexed dealId,
        address indexed creator,
        address[] jurors,
        uint64 commitDeadline,
        uint64 revealDeadline,
        uint32 quorum
    );
    event CommitmentSubmitted(uint256 indexed disputeId, address indexed juror, bytes32 commitment);
    event VoteRevealed(uint256 indexed disputeId, address indexed juror, uint8 choice);
    event DisputeFinalized(
        uint256 indexed disputeId,
        Outcome outcome,
        uint32 releaseVotes,
        uint32 refundVotes,
        uint32 splitVotes
    );
    event DisputeCancelled(uint256 indexed disputeId);

    error InvalidDeadlines();
    error InvalidQuorum();
    error InvalidJurors();
    error DisputeNotFound();
    error NotJuror();
    error AlreadyCommitted();
    error ZeroCommitment();
    error CommitPhaseOver();
    error NotRevealPhase();
    error NoCommitment();
    error AlreadyRevealed();
    error InvalidChoice();
    error InvalidReveal();
    error NotFinalizable();
    error AlreadyFinalized();
    error QuorumNotMet();
    error QuorumReached();
    error NotCreator();

    /// @notice Create a new sealed-vote dispute.
    /// @param dealId Synq deal identifier.
    /// @param jurors Whitelisted jurors (1..50, no duplicates, no zero address).
    /// @param commitDeadline Unix timestamp until which jurors may commit.
    /// @param revealDeadline Unix timestamp until which committed jurors may reveal.
    /// @param quorum Minimum number of reveals required to finalize.
    function createDispute(
        bytes32 dealId,
        address[] calldata jurors,
        uint64 commitDeadline,
        uint64 revealDeadline,
        uint32 quorum
    ) external returns (uint256 disputeId) {
        uint256 n = jurors.length;
        if (n == 0 || n > 50) revert InvalidJurors();
        if (quorum == 0 || quorum > n) revert InvalidQuorum();
        if (commitDeadline <= block.timestamp || revealDeadline <= commitDeadline) revert InvalidDeadlines();

        for (uint256 i = 0; i < n; i++) {
            address j = jurors[i];
            if (j == address(0)) revert InvalidJurors();
            for (uint256 k = 0; k < i; k++) {
                if (jurors[k] == j) revert InvalidJurors();
            }
        }

        disputeId = _disputes.length;
        _disputes.push();
        Dispute storage d = _disputes[disputeId];
        d.dealId = dealId;
        d.creator = msg.sender;
        d.commitDeadline = commitDeadline;
        d.revealDeadline = revealDeadline;
        d.quorum = quorum;

        address[] storage js = _jurors[disputeId];
        for (uint256 i = 0; i < n; i++) {
            js.push(jurors[i]);
            _isJuror[disputeId][jurors[i]] = true;
        }

        emit DisputeCreated(disputeId, dealId, msg.sender, jurors, commitDeadline, revealDeadline, quorum);
    }

    /// @notice Submit a sealed vote commitment during the commit phase.
    function commitVote(uint256 disputeId, bytes32 commitment) external {
        if (disputeId >= _disputes.length) revert DisputeNotFound();
        Dispute storage d = _disputes[disputeId];
        if (d.finalized || d.cancelled) revert AlreadyFinalized();
        if (block.timestamp >= d.commitDeadline) revert CommitPhaseOver();
        if (!_isJuror[disputeId][msg.sender]) revert NotJuror();
        if (commitment == bytes32(0)) revert ZeroCommitment();

        Ballot storage b = _ballots[disputeId][msg.sender];
        if (b.committed) revert AlreadyCommitted();
        b.commitment = commitment;
        b.committed = true;
        d.commitCount += 1;

        emit CommitmentSubmitted(disputeId, msg.sender, commitment);
    }

    /// @notice Reveal a previously committed vote during the reveal phase.
    function revealVote(uint256 disputeId, uint8 choice, bytes32 salt) external {
        if (disputeId >= _disputes.length) revert DisputeNotFound();
        Dispute storage d = _disputes[disputeId];
        if (d.finalized || d.cancelled) revert AlreadyFinalized();
        if (block.timestamp < d.commitDeadline || block.timestamp > d.revealDeadline) revert NotRevealPhase();
        if (choice > 2) revert InvalidChoice();

        Ballot storage b = _ballots[disputeId][msg.sender];
        if (!b.committed) revert NoCommitment();
        if (b.revealed) revert AlreadyRevealed();
        if (computeCommitment(disputeId, msg.sender, choice, salt) != b.commitment) revert InvalidReveal();

        b.revealed = true;
        b.choice = choice;
        d.revealCount += 1;
        if (choice == 0) {
            d.releaseVotes += 1;
        } else if (choice == 1) {
            d.refundVotes += 1;
        } else {
            d.splitVotes += 1;
        }

        emit VoteRevealed(disputeId, msg.sender, choice);
    }

    /// @notice Finalize the outcome after the reveal deadline once quorum is met.
    ///         Strict plurality wins; any tie (or no strict plurality) yields Split.
    function finalize(uint256 disputeId) external returns (Outcome) {
        if (disputeId >= _disputes.length) revert DisputeNotFound();
        Dispute storage d = _disputes[disputeId];
        if (d.finalized || d.cancelled) revert AlreadyFinalized();
        if (block.timestamp <= d.revealDeadline) revert NotFinalizable();
        if (d.revealCount < d.quorum) revert QuorumNotMet();

        d.finalized = true;

        Outcome o;
        if (d.releaseVotes > d.refundVotes && d.releaseVotes > d.splitVotes) {
            o = Outcome.ReleaseToFreelancer;
        } else if (d.refundVotes > d.releaseVotes && d.refundVotes > d.splitVotes) {
            o = Outcome.RefundClient;
        } else {
            o = Outcome.Split;
        }
        d.outcome = o;

        emit DisputeFinalized(disputeId, o, d.releaseVotes, d.refundVotes, d.splitVotes);
        return o;
    }

    /// @notice Cancel a dispute that failed to reach quorum by the reveal deadline.
    ///         Only the dispute creator may cancel.
    function cancelDispute(uint256 disputeId) external {
        if (disputeId >= _disputes.length) revert DisputeNotFound();
        Dispute storage d = _disputes[disputeId];
        if (msg.sender != d.creator) revert NotCreator();
        if (d.finalized || d.cancelled) revert AlreadyFinalized();
        if (block.timestamp <= d.revealDeadline) revert NotFinalizable();
        if (d.revealCount >= d.quorum) revert QuorumReached();

        d.cancelled = true;
        emit DisputeCancelled(disputeId);
    }

    // ------------------------------------------------------------------ views

    function disputeCount() external view returns (uint256) {
        return _disputes.length;
    }

    /// @notice Deterministic commitment hash shared with the frontend/tests.
    function computeCommitment(
        uint256 disputeId,
        address juror,
        uint8 choice,
        bytes32 salt
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(disputeId, juror, choice, salt));
    }

    function getDispute(
        uint256 disputeId
    )
        external
        view
        returns (
            bytes32 dealId,
            address creator,
            uint64 commitDeadline,
            uint64 revealDeadline,
            uint32 quorum,
            uint32 commitCount,
            uint32 revealCount,
            uint32 releaseVotes,
            uint32 refundVotes,
            uint32 splitVotes,
            bool finalized,
            bool cancelled,
            uint8 outcome
        )
    {
        if (disputeId >= _disputes.length) revert DisputeNotFound();
        Dispute storage d = _disputes[disputeId];
        return (
            d.dealId,
            d.creator,
            d.commitDeadline,
            d.revealDeadline,
            d.quorum,
            d.commitCount,
            d.revealCount,
            d.releaseVotes,
            d.refundVotes,
            d.splitVotes,
            d.finalized,
            d.cancelled,
            uint8(d.outcome)
        );
    }

    function getJurors(uint256 disputeId) external view returns (address[] memory) {
        if (disputeId >= _disputes.length) revert DisputeNotFound();
        return _jurors[disputeId];
    }

    function isJuror(uint256 disputeId, address juror) external view returns (bool) {
        return _isJuror[disputeId][juror];
    }

    /// @notice Ballot state for a juror. `choice` is only non-zero after reveal
    ///         (a revealed choice of ReleaseToFreelancer is 0, so use `revealed`
    ///         to tell whether the choice is meaningful).
    function getBallot(
        uint256 disputeId,
        address juror
    ) external view returns (bytes32 commitment, bool committed, bool revealed, uint8 choice) {
        Ballot storage b = _ballots[disputeId][juror];
        return (b.commitment, b.committed, b.revealed, b.choice);
    }
}
