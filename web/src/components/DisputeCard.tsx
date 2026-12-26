"use client";

import { useEffect, useMemo, useState } from "react";
import { ethers, type ContractTransactionResponse } from "ethers";
import AiExplainer from "./AiExplainer";
import { LockIcon } from "./icons";
import { decryptTallies, encryptVoteChoice } from "@/lib/primus";
import {
  CHAIN_ID,
  CHOICES,
  CONTRACT_ADDRESS,
  explorerTx,
  formatCountdown,
  formatDateTime,
  friendlyError,
  getPhase,
  getWriteContract,
  outcomeName,
  shortAddr,
  type Dispute,
  type ToastKind,
} from "@/lib/voting";

type Props = {
  dispute: Dispute;
  chainNow: number;
  account: string;
  adminAddress: string;
  provider: ethers.Provider;
  signer: ethers.Signer | null;
  readContract: ethers.Contract;
  onConnect: () => void;
  onRefresh: () => Promise<void>;
  onNotify: (kind: ToastKind, message: string) => void;
  anchorId?: string;
};

const PHASE_LABEL: Record<string, string> = {
  open: "FHE voting open",
  closed: "Closed · awaiting decrypt",
  finalized: "Finalized",
};

const STEP_INDEX: Record<string, number> = {
  open: 0,
  closed: 1,
  finalized: 2,
};

export default function DisputeCard({
  dispute,
  chainNow,
  account,
  adminAddress,
  provider,
  signer,
  readContract,
  onConnect,
  onRefresh,
  onNotify,
  anchorId,
}: Props) {
  const [myIsJuror, setMyIsJuror] = useState(false);
  const [myHasVoted, setMyHasVoted] = useState(false);
  const [ballotLoaded, setBallotLoaded] = useState(false);
  const [jurorVotedMap, setJurorVotedMap] = useState<Record<string, boolean>>({});
  const [selectedChoice, setSelectedChoice] = useState<number | null>(null);
  const [localBusy, setLocalBusy] = useState("");
  const [lastTx, setLastTx] = useState("");

  const phase = getPhase(dispute);
  const isAdmin =
    !!account && !!adminAddress && account.toLowerCase() === adminAddress.toLowerCase();
  const deadlinePassed = chainNow >= dispute.deadline;
  const canClose = phase === "open" && (isAdmin || deadlinePassed);
  const jurorsKey = dispute.jurors.join(",");

  const writeContract = useMemo(() => (signer ? getWriteContract(signer) : null), [signer]);

  const secondsLeft = phase === "open" && dispute.deadline > chainNow ? dispute.deadline - chainNow : 0;
  const totalVotes =
    dispute.finalTallies[0] + dispute.finalTallies[1] + dispute.finalTallies[2];
  const showTallies = phase === "finalized";
  const step = STEP_INDEX[phase] ?? 0;

  // Load connected wallet's juror/vote status + all known jurors' hasVoted status.
  useEffect(() => {
    let cancelled = false;
    setBallotLoaded(false);
    async function load() {
      try {
        if (account && ethers.isAddress(account)) {
          const [jurorFlag, votedFlag] = await Promise.all([
            readContract.isJuror(dispute.id, account),
            readContract.hasVoted(dispute.id, account),
          ]);
          if (!cancelled) {
            setMyIsJuror(Boolean(jurorFlag));
            setMyHasVoted(Boolean(votedFlag));
          }
        } else if (!cancelled) {
          setMyIsJuror(false);
          setMyHasVoted(false);
        }
      } catch {
        if (!cancelled) {
          setMyIsJuror(false);
          setMyHasVoted(false);
        }
      } finally {
        if (!cancelled) setBallotLoaded(true);
      }

      if (dispute.jurors.length > 0) {
        try {
          const entries = await Promise.all(
            dispute.jurors.map(async (j) => {
              const voted = Boolean(await readContract.hasVoted(dispute.id, j));
              return [j.toLowerCase(), voted] as const;
            })
          );
          if (!cancelled) {
            const map: Record<string, boolean> = {};
            for (const [addr, v] of entries) map[addr] = v;
            setJurorVotedMap(map);
          }
        } catch {
          // status display only; ignore transient RPC failures
        }
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [account, readContract, dispute.id, dispute.voteCount, jurorsKey]);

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

  async function handleFheVote() {
    if (!account || !signer || selectedChoice === null) return;
    setLocalBusy("vote");
    setLastTx("");
    try {
      onNotify("info", "Encrypting vote with Primus FHETransform SDK…");
      const { encryptedChoice, fee } = await encryptVoteChoice({
        provider,
        signer,
        contractAddress: CONTRACT_ADDRESS,
        userAddress: account,
        choice: selectedChoice,
        chainId: CHAIN_ID,
      });

      const write = getWriteContract(signer);
      const tx = await write.vote(dispute.id, encryptedChoice, { value: fee });
      setLastTx(tx.hash);
      const receipt = await tx.wait();
      if (receipt && receipt.status === 0) throw new Error("vote reverted on-chain");
      onNotify("success", "Encrypted FHE vote cast and tallied homomorphically on-chain.");
      setSelectedChoice(null);
      await onRefresh();
    } catch (err) {
      onNotify("error", friendlyError(err));
    } finally {
      setLocalBusy("");
    }
  }

  async function handleCloseVoting() {
    await sendTx(
      "close",
      (c) => c.closeVoting(dispute.id),
      "Voting closed and tally handles marked publicly decryptable on Primus ACL."
    );
  }

  async function handleDecryptAndFinalize() {
    if (!signer) {
      onNotify("info", "Connect your wallet first.");
      onConnect();
      return;
    }
    setLocalBusy("finalize");
    setLastTx("");
    try {
      onNotify("info", "Requesting KMS public decryption from Primus Jazz…");
      const { cleartexts, decryptionProof } = await decryptTallies({
        provider,
        signer,
        tallyHandles: dispute.tallyHandles,
      });

      const write = getWriteContract(signer);
      const tx = await write.finalize(dispute.id, cleartexts, decryptionProof);
      setLastTx(tx.hash);
      const receipt = await tx.wait();
      if (receipt && receipt.status === 0) throw new Error("finalize reverted on-chain");
      onNotify("success", "KMS decryption proof verified and outcome finalized on-chain.");
      await onRefresh();
    } catch (err) {
      onNotify("error", friendlyError(err));
    } finally {
      setLocalBusy("");
    }
  }

  const winnerIsSplit = dispute.outcome === 3;
  const splitByPlurality =
    winnerIsSplit &&
    dispute.finalTallies[2] > dispute.finalTallies[0] &&
    dispute.finalTallies[2] > dispute.finalTallies[1];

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
            {dispute.creator ? (
              <span className="muted small">· creator {shortAddr(dispute.creator)}</span>
            ) : null}
          </div>
        </div>
        <div className="quorum-chip">
          <span className="quorum-num">
            {Math.min(dispute.voteCount, dispute.quorum)}/{dispute.quorum}
          </span>
          <span className="quorum-label">quorum votes</span>
        </div>
      </div>

      {/* ---------------------------------------------------------- step track */}
      <div className="step-track" aria-label="FHE voting phases">
        {[
          { label: "Encrypt & Vote", sub: "FHE ballot" },
          { label: "Close & ACL", sub: "allow decrypt" },
          { label: "KMS Finalize", sub: "verify proof" },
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
          {phase === "open" && !deadlinePassed && (
            <>
              <span className="deadline-label">Voting closes in</span>
              <span className="deadline-value">{formatCountdown(secondsLeft)}</span>
              <span className="muted tiny">at {formatDateTime(dispute.deadline)}</span>
            </>
          )}
          {phase === "open" && deadlinePassed && (
            <>
              <span className="deadline-label">Deadline passed</span>
              <span className="deadline-value small-val">Ready to close</span>
              <span className="muted tiny">at {formatDateTime(dispute.deadline)}</span>
            </>
          )}
          {phase === "closed" && (
            <>
              <span className="deadline-label">Tallies unlocked</span>
              <span className="deadline-value small-val">Ready for KMS decrypt</span>
              <span className="muted tiny">at {formatDateTime(dispute.deadline)}</span>
            </>
          )}
          {phase === "finalized" && (
            <>
              <span className="deadline-label">Resolved</span>
              <span className="deadline-value small-val">On-chain</span>
              <span className="muted tiny">at {formatDateTime(dispute.deadline)}</span>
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
              {dispute.voteCount}
              {dispute.jurors.length > 0 ? `/${dispute.jurors.length}` : ""} voted
            </span>
          </div>
          {dispute.jurors.length > 0 ? (
            <ul className="juror-list">
              {dispute.jurors.map((juror, idx) => {
                const voted = jurorVotedMap[juror.toLowerCase()];
                const isMe = !!account && juror.toLowerCase() === account.toLowerCase();
                return (
                  <li key={juror} className={`juror-row ${isMe ? "me" : ""}`}>
                    <div className="juror-ident">
                      <span className="juror-index">J{idx + 1}</span>
                      <span className="mono">{shortAddr(juror, 5)}</span>
                      {isMe ? <span className="you-chip">you</span> : null}
                    </div>
                    <div className="juror-state">
                      {voted ? (
                        <span className="mini-badge committed">Voted · FHE encrypted</span>
                      ) : (
                        <span className="mini-badge waiting">
                          {phase === "open" ? "Awaiting vote" : "Did not vote"}
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted small">
              Juror list is emitted in the <span className="mono">DisputeCreated</span> event log.
              Connect your wallet to check your juror eligibility directly on-chain.
            </p>
          )}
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
                <h4>Final decrypted tally</h4>
                <span className="muted small">
                  {totalVotes} valid vote{totalVotes === 1 ? "" : "s"}
                </span>
              </div>
              <div className="tally-rows">
                {[
                  { label: "Release to Freelancer", count: dispute.finalTallies[0], tone: "emerald" },
                  { label: "Refund Client", count: dispute.finalTallies[1], tone: "rose" },
                  { label: "Split", count: dispute.finalTallies[2], tone: "amber" },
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
                <b>Tallies are FHE-encrypted</b>
                <p className="muted small">
                  Votes are added homomorphically inside Primus FHEExecutor. Individual choices are
                  never revealed on-chain — only the final aggregate tallies are decrypted via KMS.
                </p>
                <div className="commitment-line">
                  <span className="muted tiny">Tally handles</span>
                  <span className="mono tiny wrap">
                    {dispute.tallyHandles.map((h) => shortAddr(h, 6)).join(" · ")}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* outcome banner */}
          {phase === "finalized" && (
            <div
              className={`outcome-banner ${
                dispute.outcome === 1
                  ? "outcome-release"
                  : dispute.outcome === 2
                    ? "outcome-refund"
                    : "outcome-split"
              }`}
            >
              <span className="outcome-eyebrow">Final outcome (KMS verified)</span>
              <span className="outcome-name">{outcomeName(dispute.outcome)}</span>
              {outcomeDescription ? <span className="outcome-desc">{outcomeDescription}</span> : null}
            </div>
          )}

          {/* action area */}
          <div className="action-area">
            {phase === "open" && (
              <>
                {!account ? (
                  <div className="action-empty">
                    <p className="muted small">Connect a juror wallet to cast an FHE-encrypted vote.</p>
                    <button type="button" className="btn btn-primary" onClick={onConnect}>
                      Connect wallet
                    </button>
                  </div>
                ) : !ballotLoaded ? (
                  <div className="action-empty">
                    <span className="spinner" />
                    <p className="muted small">Checking your juror eligibility…</p>
                  </div>
                ) : !myIsJuror ? (
                  <div className="action-note">
                    <b>Spectator view</b>
                    <p className="muted small">
                      Connected wallet {shortAddr(account)} is not on this jury panel. Only
                      whitelisted jurors can cast an encrypted vote.
                    </p>
                  </div>
                ) : myHasVoted ? (
                  <div className="action-note done-note">
                    <b>✓ Your FHE vote is recorded</b>
                    <p className="muted small">
                      Your encrypted ballot was added homomorphically to the on-chain tally handles.
                    </p>
                  </div>
                ) : deadlinePassed ? (
                  <div className="action-note">
                    <b>Voting deadline passed</b>
                    <p className="muted small">
                      No new votes can be cast. Close voting to mark the encrypted tallies publicly
                      decryptable.
                    </p>
                  </div>
                ) : (
                  <div className="vote-box">
                    <div className="vote-box-title">
                      <b>Cast your FHE-encrypted vote</b>
                      <span className="muted small">Primus FHETransform</span>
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
                      onClick={handleFheVote}
                      disabled={selectedChoice === null || !!localBusy}
                    >
                      {localBusy === "vote"
                        ? "Encrypting & casting vote…"
                        : selectedChoice === null
                          ? "Pick an option to encrypt"
                          : `Encrypt & cast "${CHOICES[selectedChoice].short}" vote`}
                    </button>
                    <p className="muted tiny">
                      Encrypted locally via <span className="mono">@primuslabs/fhetransform-sdk</span>.
                      Requires a small tBNB FHE fee (~0.00094 tBNB) + gas.
                    </p>
                  </div>
                )}

                {canClose ? (
                  <div className="action-note">
                    <b>Close voting & unlock tallies</b>
                    <p className="muted small">
                      Marks the 3 encrypted tally handles publicly decryptable on the Primus ACL so
                      Jazz KMS can sign the aggregate counts.
                    </p>
                    <button
                      type="button"
                      className="btn btn-ghost btn-block"
                      onClick={handleCloseVoting}
                      disabled={!!localBusy || !account}
                    >
                      {localBusy === "close" ? "Closing voting…" : "Close voting"}
                    </button>
                  </div>
                ) : null}
              </>
            )}

            {phase === "closed" && (
              <div className="action-note done-note">
                <b>Ready for KMS public decryption</b>
                <p className="muted small">
                  Tally handles are unlocked on Primus ACL. Fetch the KMS threshold signature via
                  Primus SDK and finalize the outcome on-chain.
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-block"
                  onClick={handleDecryptAndFinalize}
                  disabled={!!localBusy || !account}
                >
                  {localBusy === "finalize"
                    ? "Decrypting & finalizing…"
                    : account
                      ? "Decrypt tallies & finalize"
                      : "Connect wallet to finalize"}
                </button>
              </div>
            )}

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
