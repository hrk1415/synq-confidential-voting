"use client";

import { useEffect, useMemo, useState } from "react";
import { ethers, type ContractTransactionResponse } from "ethers";
import AiExplainer from "./AiExplainer";
import { LockIcon } from "./icons";
import {
  CHOICES,
  CONTRACT_ADDRESS,
  choiceLabel,
  computeCommitmentLocal,
  explorerTx,
  formatCountdown,
  formatDateTime,
  friendlyError,
  getPhase,
  getWriteContract,
  outcomeName,
  savedVoteKey,
  shortAddr,
  type Ballot,
  type Dispute,
  type SavedVote,
  type ToastKind,
} from "@/lib/voting";

type Props = {
  dispute: Dispute;
  chainNow: number;
  account: string;
  signer: ethers.Signer | null;
  readContract: ethers.Contract;
  onConnect: () => void;
  onRefresh: () => Promise<void>;
  onNotify: (kind: ToastKind, message: string) => void;
  anchorId?: string;
};

const PHASE_LABEL: Record<string, string> = {
  commit: "Commit phase",
  reveal: "Reveal phase",
  finalize: "Awaiting finalize",
  finalized: "Finalized",
  cancelled: "Cancelled",
};

const STEP_INDEX: Record<string, number> = {
  commit: 0,
  reveal: 1,
  finalize: 2,
  finalized: 3,
  cancelled: 3,
};

export default function DisputeCard({
  dispute,
  chainNow,
  account,
  signer,
  readContract,
  onConnect,
  onRefresh,
  onNotify,
  anchorId,
}: Props) {
  const [ballot, setBallot] = useState<Ballot | null>(null);
  const [ballotLoaded, setBallotLoaded] = useState(false);
  const [jurorBallots, setJurorBallots] = useState<Record<string, Ballot>>({});
  const [savedVote, setSavedVote] = useState<SavedVote | null>(null);
  const [selectedChoice, setSelectedChoice] = useState<number | null>(null);
  const [manualChoice, setManualChoice] = useState(0);
  const [manualSalt, setManualSalt] = useState("");
  const [localBusy, setLocalBusy] = useState("");
  const [lastTx, setLastTx] = useState("");

  const phase = getPhase(dispute, chainNow);
  const isJuror =
    !!account && dispute.jurors.some((j) => j.toLowerCase() === account.toLowerCase());
  const isCreator = !!account && dispute.creator.toLowerCase() === account.toLowerCase();
  const jurorsKey = dispute.jurors.join(",");

  const writeContract = useMemo(() => (signer ? getWriteContract(signer) : null), [signer]);

  const deadline =
    phase === "commit" ? dispute.commitDeadline : phase === "reveal" ? dispute.revealDeadline : 0;
  const secondsLeft = deadline > chainNow ? deadline - chainNow : 0;
  const totalVotes = dispute.releaseVotes + dispute.refundVotes + dispute.splitVotes;
  const showTallies =
    phase === "reveal" || phase === "finalize" || phase === "finalized" || phase === "cancelled";
  const tallyTitle =
    phase === "finalized"
      ? "Final tally"
      : phase === "cancelled"
        ? "Revealed votes (quorum not met)"
        : "Live tally (revealed votes)";
  const step = STEP_INDEX[phase] ?? 0;

  // Load my ballot + all jurors' public ballot statuses whenever counts change.
  useEffect(() => {
    let cancelled = false;
    setBallotLoaded(false);
    async function load() {
      try {
        if (account && ethers.isAddress(account)) {
          const b = await readContract.getBallot(dispute.id, account);
          if (!cancelled) {
            setBallot({
              commitment: b.commitment,
              committed: b.committed,
              revealed: b.revealed,
              choice: Number(b.choice),
            });
          }
        } else if (!cancelled) {
          setBallot(null);
        }
      } catch {
        if (!cancelled) setBallot(null);
      } finally {
        if (!cancelled) setBallotLoaded(true);
      }

      try {
        const entries = await Promise.all(
          dispute.jurors.map(async (j) => {
            const b = await readContract.getBallot(dispute.id, j);
            return [
              j.toLowerCase(),
              {
                commitment: b.commitment,
                committed: b.committed,
                revealed: b.revealed,
                choice: Number(b.choice),
              },
            ] as const;
          })
        );
        if (!cancelled) {
          const map: Record<string, Ballot> = {};
          for (const [addr, b] of entries) map[addr] = b;
          setJurorBallots(map);
        }
      } catch {
        // status display only; ignore transient RPC failures
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [account, readContract, dispute.id, dispute.commitCount, dispute.revealCount, jurorsKey]);

  // Load the locally saved secret (choice + salt) for this browser.
  useEffect(() => {
    if (!account || typeof window === "undefined") {
      setSavedVote(null);
      return;
    }
    try {
      const raw = window.localStorage.getItem(savedVoteKey(dispute.id, account));
      if (!raw) {
        setSavedVote(null);
        return;
      }
      const parsed = JSON.parse(raw) as SavedVote;
      if (
        parsed.disputeId === dispute.id &&
        parsed.juror.toLowerCase() === account.toLowerCase() &&
        parsed.contract.toLowerCase() === CONTRACT_ADDRESS.toLowerCase()
      ) {
        setSavedVote(parsed);
      } else {
        setSavedVote(null);
      }
    } catch {
      setSavedVote(null);
    }
  }, [account, dispute.id, dispute.commitCount, dispute.revealCount]);

  async function sendTx(
    label: string,
    fn: (contract: ethers.Contract) => Promise<ContractTransactionResponse>,
    successMessage: string
  ): Promise<boolean> {
    if (!signer || !writeContract) {
      onNotify("info", "Connect your wallet first.");
      onConnect();
      return false;
    }
    setLocalBusy(label);
    setLastTx("");
    try {
      const tx = await fn(writeContract);
      setLastTx(tx.hash);
      const receipt = await tx.wait();
      if (receipt && receipt.status === 0) throw new Error("Transaction reverted on-chain");
      onNotify("success", successMessage);
      await onRefresh();
      return true;
    } catch (err) {
      onNotify("error", friendlyError(err));
      return false;
    } finally {
      setLocalBusy("");
    }
  }

  async function handleCommit() {
    if (!account || selectedChoice === null) return;
    const salt = ethers.hexlify(ethers.randomBytes(32));
    const commitment = computeCommitmentLocal(dispute.id, account, selectedChoice, salt);
    const ok = await sendTx(
      "commit",
      (c) => c.commitVote(dispute.id, commitment),
      "Sealed commitment submitted — your choice is hidden on-chain."
    );
    if (ok) {
      const saved: SavedVote = {
        disputeId: dispute.id,
        contract: CONTRACT_ADDRESS,
        juror: account,
        choice: selectedChoice,
        salt,
        commitment,
        savedAt: new Date().toISOString(),
      };
      try {
        window.localStorage.setItem(savedVoteKey(dispute.id, account), JSON.stringify(saved));
      } catch {
        // localStorage may be blocked; manual reveal still works with the salt
      }
      setSavedVote(saved);
      setSelectedChoice(null);
      onNotify(
        "info",
        "Choice + salt are saved in this browser. Reveal them after the commit deadline."
      );
    }
  }

  async function handleReveal(choice: number, salt: string) {
    const validSalt = ethers.isHexString(salt, 32);
    if (!validSalt) {
      onNotify("error", "Salt must be a 32-byte hex value (0x + 64 hex characters).");
      return;
    }
    const ok = await sendTx(
      "reveal",
      (c) => c.revealVote(dispute.id, choice, salt),
      "Vote revealed and tallied on-chain."
    );
    if (ok && account) {
      try {
        window.localStorage.removeItem(savedVoteKey(dispute.id, account));
      } catch {
        // ignore
      }
      setSavedVote(null);
      setManualSalt("");
    }
  }

  async function handleFinalize() {
    await sendTx("finalize", (c) => c.finalize(dispute.id), "Outcome finalized on-chain.");
  }

  async function handleCancel() {
    await sendTx("cancel", (c) => c.cancelDispute(dispute.id), "Dispute cancelled (quorum not met).");
  }

  const savedMatchesOnChain =
    !!savedVote &&
    !!ballot &&
    savedVote.commitment.toLowerCase() === ballot.commitment.toLowerCase();

  const winnerIsSplit = dispute.outcome === 3;
  const splitByPlurality =
    winnerIsSplit &&
    dispute.splitVotes > dispute.releaseVotes &&
    dispute.splitVotes > dispute.refundVotes;

  const outcomeDescription =
    dispute.outcome === 1
      ? "The jury released the disputed amount to the freelancer."
      : dispute.outcome === 2
        ? "The jury voted to refund the client."
        : dispute.outcome === 3
          ? splitByPlurality
            ? "The jury voted to split the disputed amount."
            : "No option had a strict plurality, so the Split fallback applies."
          : "";

  return (
    <article className={`dispute-card dispute-${phase}`}>
      {/* ------------------------------------------------------------- header */}
      <div className="dispute-top">
        <div className="dispute-heading">
          <div className="dispute-title-row">
            <span className="dispute-id">Dispute #{dispute.id}</span>
            <span className={`status-badge status-${phase}`}>
              <i className="dot" />
              {PHASE_LABEL[phase]}
            </span>
          </div>
          <div className="deal-line">
            <span className="mono" title={dispute.dealId}>
              {shortAddr(dispute.dealId, 10)}
            </span>
            <span className="muted small">· creator {shortAddr(dispute.creator)}</span>
          </div>
        </div>
        <div className="quorum-chip">
          <span className="quorum-num">
            {Math.min(dispute.revealCount, dispute.quorum)}/{dispute.quorum}
          </span>
          <span className="quorum-label">quorum revealed</span>
        </div>
      </div>

      {/* ---------------------------------------------------------- step track */}
      <div className="step-track" aria-label="Voting phases">
        {[
          { label: "Commit", sub: "seal vote" },
          { label: "Reveal", sub: "open vote" },
          { label: "Finalize", sub: "outcome" },
        ].map((s, i) => (
          <div
            key={s.label}
            className={`step-chip ${i < step ? "done" : ""} ${i === step ? "active" : ""}`}
          >
            <span className="step-num">{i < step ? "✓" : i + 1}</span>
            <span className="step-text">
              <b>{s.label}</b>
              <small>{s.sub}</small>
            </span>
          </div>
        ))}
        <div className="deadline-box">
          {phase === "commit" && (
            <>
              <span className="deadline-label">Commit closes in</span>
              <span className="deadline-value">{formatCountdown(secondsLeft)}</span>
              <span className="muted tiny">at {formatDateTime(dispute.commitDeadline)}</span>
            </>
          )}
          {phase === "reveal" && (
            <>
              <span className="deadline-label">Reveal closes in</span>
              <span className="deadline-value">{formatCountdown(secondsLeft)}</span>
              <span className="muted tiny">at {formatDateTime(dispute.revealDeadline)}</span>
            </>
          )}
          {phase === "finalize" && (
            <>
              <span className="deadline-label">Reveal window closed</span>
              <span className="deadline-value small-val">Ready to resolve</span>
              <span className="muted tiny">at {formatDateTime(dispute.revealDeadline)}</span>
            </>
          )}
          {(phase === "finalized" || phase === "cancelled") && (
            <>
              <span className="deadline-label">Resolved</span>
              <span className="deadline-value small-val">
                {phase === "finalized" ? "On-chain" : "Cancelled"}
              </span>
              <span className="muted tiny">at {formatDateTime(dispute.revealDeadline)}</span>
            </>
          )}
        </div>
      </div>

      {/* --------------------------------------------------------------- body */}
      <div className="dispute-body">
        {/* jury column */}
        <section className="jury-col">
          <div className="col-title-row">
            <h4>Jury panel</h4>
            <span className="muted small">
              {dispute.commitCount}/{dispute.jurors.length} committed · {dispute.revealCount}/
              {dispute.jurors.length} revealed
            </span>
          </div>
          <ul className="juror-list">
            {dispute.jurors.map((juror, idx) => {
              const jb = jurorBallots[juror.toLowerCase()];
              const isMe = !!account && juror.toLowerCase() === account.toLowerCase();
              return (
                <li key={juror} className={`juror-row ${isMe ? "me" : ""}`}>
                  <div className="juror-ident">
                    <span className="juror-index">J{idx + 1}</span>
                    <span className="mono">{shortAddr(juror, 5)}</span>
                    {isMe ? <span className="you-chip">you</span> : null}
                  </div>
                  <div className="juror-state">
                    {jb?.revealed ? (
                      <span className="mini-badge revealed">
                        Revealed · {choiceLabel(jb.choice)}
                      </span>
                    ) : jb?.committed ? (
                      <span className="mini-badge committed">Committed · sealed</span>
                    ) : (
                      <span className="mini-badge waiting">
                        {phase === "commit" ? "Awaiting commit" : "No commitment"}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="hash-note">
            <span className="muted tiny">Deal hash</span>
            <span className="mono tiny wrap">{dispute.dealId}</span>
          </div>
        </section>

        {/* action / tally column */}
        <section className="action-col">
          {/* tallies */}
          {showTallies ? (
            <div className="tally-box">
              <div className="col-title-row">
                <h4>{tallyTitle}</h4>
                <span className="muted small">
                  {totalVotes} vote{totalVotes === 1 ? "" : "s"} revealed
                </span>
              </div>
              <div className="tally-rows">
                {[
                  { label: "Release to Freelancer", count: dispute.releaseVotes, tone: "emerald" },
                  { label: "Refund Client", count: dispute.refundVotes, tone: "rose" },
                  { label: "Split", count: dispute.splitVotes, tone: "amber" },
                ].map((row) => {
                  const pct = totalVotes > 0 ? Math.round((row.count / totalVotes) * 100) : 0;
                  return (
                    <div className="tally-row" key={row.label}>
                      <div className="tally-label-line">
                        <span>{row.label}</span>
                        <b>
                          {row.count} <small className="muted">({pct}%)</small>
                        </b>
                      </div>
                      <div className="tally-track">
                        <div
                          className={`tally-fill tone-${row.tone}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="tally-sealed">
              <span className="lock-icon">
                <LockIcon size={20} />
              </span>
              <div>
                <b>Tallies are sealed</b>
                <p className="muted small">
                  Commitments are one-way hashes. No one — not even the contract — can read a choice
                  during the commit phase.
                </p>
              </div>
            </div>
          )}

          {/* outcome banner */}
          {(phase === "finalized" || phase === "cancelled") && (
            <div
              className={`outcome-banner ${
                phase === "cancelled"
                  ? "outcome-cancelled"
                  : dispute.outcome === 1
                    ? "outcome-release"
                    : dispute.outcome === 2
                      ? "outcome-refund"
                      : "outcome-split"
              }`}
            >
              <span className="outcome-eyebrow">
                {phase === "cancelled" ? "Dispute closed" : "Final outcome"}
              </span>
              <span className="outcome-name">{outcomeName(dispute.outcome, dispute.cancelled)}</span>
              {outcomeDescription ? <span className="outcome-desc">{outcomeDescription}</span> : null}
            </div>
          )}

          {/* action area */}
          <div className="action-area">
            {phase === "commit" && (
              <>
                {!account ? (
                  <div className="action-empty">
                    <p className="muted small">Connect a juror wallet to submit your sealed vote.</p>
                    <button type="button" className="btn btn-primary" onClick={onConnect}>
                      Connect wallet
                    </button>
                  </div>
                ) : !isJuror ? (
                  <div className="action-note">
                    <b>Spectator view</b>
                    <p className="muted small">
                      Connected wallet {shortAddr(account)} is not on this jury panel. Only
                      whitelisted jurors can commit a vote.
                    </p>
                  </div>
                ) : !ballotLoaded ? (
                  <div className="action-empty">
                    <span className="spinner" />
                    <p className="muted small">Checking your juror ballot…</p>
                  </div>
                ) : ballot?.committed ? (
                  <div className="action-note done-note">
                    <b>✓ Your commitment is sealed</b>
                    <p className="muted small">
                      Only the hash is on-chain. Reveal opens at {formatDateTime(dispute.commitDeadline)}.
                    </p>
                    <div className="commitment-line">
                      <span className="muted tiny">commitment</span>
                      <span className="mono tiny wrap">{ballot.commitment}</span>
                    </div>
                  </div>
                ) : (
                  <div className="vote-box">
                    <div className="vote-box-title">
                      <b>Cast your sealed vote</b>
                      <span className="muted small">As juror J{dispute.jurors.findIndex((j) => j.toLowerCase() === account.toLowerCase()) + 1}</span>
                    </div>
                    <div className="choice-grid">
                      {CHOICES.map((c) => (
                        <button
                          type="button"
                          key={c.value}
                          aria-pressed={selectedChoice === c.value}
                          className={`choice-card tone-${c.tone} ${
                            selectedChoice === c.value ? "selected" : ""
                          }`}
                          onClick={() => setSelectedChoice(c.value)}
                          disabled={!!localBusy}
                        >
                          <span className="choice-radio" />
                          <span className="choice-copy">
                            <b>{c.label}</b>
                            <small>{c.description}</small>
                          </span>
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-block"
                      onClick={handleCommit}
                      disabled={selectedChoice === null || !!localBusy}
                    >
                      {localBusy === "commit"
                        ? "Sealing commitment…"
                        : selectedChoice === null
                          ? "Pick an option to seal"
                          : `Seal "${CHOICES[selectedChoice].short}" vote`}
                    </button>
                    <p className="muted tiny">
                      Your browser keeps the choice + salt so you can reveal it later. Only the
                      commitment hash is sent on-chain now.
                    </p>
                  </div>
                )}
              </>
            )}

            {phase === "reveal" && (
              <>
                {!account ? (
                  <div className="action-empty">
                    <p className="muted small">Connect a juror wallet to reveal your sealed vote.</p>
                    <button type="button" className="btn btn-primary" onClick={onConnect}>
                      Connect wallet
                    </button>
                  </div>
                ) : !isJuror ? (
                  <div className="action-note">
                    <b>Reveal phase in progress</b>
                    <p className="muted small">
                      Jurors are revealing their commitments. The final tally appears as votes are
                      revealed, and the outcome can be finalized once the window closes.
                    </p>
                  </div>
                ) : !ballotLoaded ? (
                  <div className="action-empty">
                    <span className="spinner" />
                    <p className="muted small">Checking your juror ballot…</p>
                  </div>
                ) : ballot?.revealed ? (
                  <div className="action-note done-note">
                    <b>✓ Your vote is revealed</b>
                    <p className="muted small">
                      Choice: <b>{choiceLabel(ballot.choice)}</b>. Tallied on-chain.
                    </p>
                  </div>
                ) : !ballot?.committed ? (
                  <div className="action-note">
                    <b>No commitment found</b>
                    <p className="muted small">
                      This wallet did not commit during the commit phase, so it cannot reveal.
                    </p>
                  </div>
                ) : savedMatchesOnChain && savedVote ? (
                  <div className="vote-box">
                    <div className="vote-box-title">
                      <b>Reveal your sealed vote</b>
                      <span className="muted small">
                        {formatCountdown(secondsLeft)} left in reveal window
                      </span>
                    </div>
                    <div className="reveal-secret">
                      <span className="muted small">Saved choice</span>
                      <b>{choiceLabel(savedVote.choice)}</b>
                      <span className="muted tiny">
                        salt {shortAddr(savedVote.salt, 8)} · matches your on-chain commitment
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary btn-block"
                      onClick={() => handleReveal(savedVote.choice, savedVote.salt)}
                      disabled={!!localBusy}
                    >
                      {localBusy === "reveal" ? "Revealing vote…" : "Reveal my vote"}
                    </button>
                  </div>
                ) : (
                  <div className="vote-box">
                    <div className="vote-box-title">
                      <b>Reveal vote manually</b>
                      <span className="muted small">
                        {formatCountdown(secondsLeft)} left in reveal window
                      </span>
                    </div>
                    {savedVote && !savedMatchesOnChain ? (
                      <div className="alert alert-warn">
                        This browser&apos;s saved secret does not match your on-chain commitment. Use
                        the original choice + salt.
                      </div>
                    ) : (
                      <p className="muted small">
                        No saved secret was found in this browser. Enter the choice and salt you used
                        when committing.
                      </p>
                    )}
                    <label className="field">
                      <span>Choice</span>
                      <select
                        value={manualChoice}
                        onChange={(e) => setManualChoice(Number(e.target.value))}
                      >
                        {CHOICES.map((c) => (
                          <option key={c.value} value={c.value}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>Salt (bytes32 hex)</span>
                      <input
                        className="mono"
                        value={manualSalt}
                        onChange={(e) => setManualSalt(e.target.value.trim())}
                        placeholder="0x… 64 hex characters"
                        spellCheck={false}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary btn-block"
                      onClick={() => handleReveal(manualChoice, manualSalt)}
                      disabled={!!localBusy || !manualSalt}
                    >
                      {localBusy === "reveal" ? "Revealing vote…" : "Reveal vote"}
                    </button>
                  </div>
                )}
              </>
            )}

            {phase === "finalize" &&
              (dispute.revealCount >= dispute.quorum ? (
                <div className="action-note done-note">
                  <b>Quorum reached — finalize the outcome</b>
                  <p className="muted small">
                    {dispute.revealCount} of {dispute.quorum} required reveals are in. The reveal
                    window has closed. Anyone can finalize the result on-chain.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary btn-block"
                    onClick={handleFinalize}
                    disabled={!!localBusy || !account}
                  >
                    {localBusy === "finalize"
                      ? "Finalizing…"
                      : account
                        ? "Finalize outcome"
                        : "Connect wallet to finalize"}
                  </button>
                </div>
              ) : (
                <div className="action-note warn-note">
                  <b>Quorum not met</b>
                  <p className="muted small">
                    Only {dispute.revealCount} of {dispute.quorum} required votes were revealed before
                    the deadline, so no outcome can be finalized.
                  </p>
                  {isCreator ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-block"
                      onClick={handleCancel}
                      disabled={!!localBusy}
                    >
                      {localBusy === "cancel" ? "Cancelling…" : "Cancel dispute"}
                    </button>
                  ) : (
                    <p className="muted tiny">Only the dispute creator can cancel it.</p>
                  )}
                </div>
              ))}

            {lastTx ? (
              <a className="tx-link" href={explorerTx(lastTx)} target="_blank" rel="noreferrer">
                View last transaction on BscScan ↗
              </a>
            ) : null}
          </div>

          {/* AI explainer */}
          <div id={anchorId} className="ai-anchor">
            <AiExplainer dispute={dispute} phase={phase} chainNow={chainNow} />
          </div>
        </section>
      </div>
    </article>
  );
}
