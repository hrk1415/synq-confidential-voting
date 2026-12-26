"use client";

import { useState, type FormEvent } from "react";
import { ethers } from "ethers";
import { shortAddr } from "@/lib/voting";

export type CreateDisputeInput = {
  dealLabel: string;
  jurors: string[];
  votingSeconds: number;
  quorum: number;
};

type Props = {
  account: string;
  adminAddress: string;
  walletReady: boolean;
  busy: boolean;
  onCreate: (input: CreateDisputeInput) => Promise<boolean>;
  notify: (kind: "success" | "error" | "info", message: string) => void;
};

function parseJurors(text: string): { jurors: string[]; error?: string } {
  const parts = text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const jurors: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    if (!ethers.isAddress(p)) return { jurors: [], error: `Invalid address: ${p}` };
    const checksum = ethers.getAddress(p);
    const key = checksum.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    jurors.push(checksum);
  }
  if (jurors.length === 0) return { jurors: [], error: "Add at least one juror address." };
  if (jurors.length > 50) return { jurors: [], error: "Maximum 50 jurors per dispute." };
  return { jurors };
}

export default function CreateDisputeForm({
  account,
  adminAddress,
  walletReady,
  busy,
  onCreate,
  notify,
}: Props) {
  const [dealLabel, setDealLabel] = useState("Deal #001 — Website redesign");
  const [jurorsText, setJurorsText] = useState("");
  const [votingSeconds, setVotingSeconds] = useState(300);
  const [quorum, setQuorum] = useState(2);
  const [formError, setFormError] = useState("");

  const isAdmin =
    !!account && !!adminAddress && account.toLowerCase() === adminAddress.toLowerCase();

  function addMyWallet() {
    if (!account) {
      notify("info", "Connect your wallet first to add it as a juror.");
      return;
    }
    const parsed = parseJurors(jurorsText);
    if (parsed.jurors.some((j) => j.toLowerCase() === account.toLowerCase())) {
      notify("info", "Connected wallet is already in the juror list.");
      return;
    }
    setJurorsText((prev) => (prev.trim() ? `${prev.trim()}\n${account}` : account));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError("");
    if (!account) {
      setFormError("Connect your wallet first.");
      return;
    }
    if (!walletReady) {
      setFormError("Your wallet is on another network. Switch it to BNB Testnet (chain 97) first.");
      return;
    }
    if (adminAddress && !isAdmin) {
      setFormError(
        `Only the contract admin (${shortAddr(adminAddress, 6)}) can create disputes on ConfidentialVotingPrimus.`
      );
      return;
    }
    if (!dealLabel.trim()) {
      setFormError("Enter a deal name or deal ID.");
      return;
    }
    const parsed = parseJurors(jurorsText);
    if (parsed.error) {
      setFormError(parsed.error);
      return;
    }
    if (!Number.isFinite(votingSeconds) || votingSeconds < 30) {
      setFormError("Voting window must be at least 30 seconds.");
      return;
    }
    if (!Number.isFinite(quorum) || quorum < 1 || quorum > parsed.jurors.length) {
      setFormError(`Quorum must be between 1 and ${parsed.jurors.length}.`);
      return;
    }
    const ok = await onCreate({
      dealLabel: dealLabel.trim(),
      jurors: parsed.jurors,
      votingSeconds: Math.floor(votingSeconds),
      quorum: Math.floor(quorum),
    });
    if (ok) {
      setDealLabel("Deal #002 — Mobile app milestone");
      setVotingSeconds(300);
    }
  }

  return (
    <form className="panel create-panel" onSubmit={handleSubmit}>
      <div className="panel-head">
        <div>
          <h3>Open a new FHE confidential dispute</h3>
          <p className="muted">
            Create a jury panel on Primus FHETransform. Jurors encrypt their vote client-side with
            Primus SDK; tallies are computed homomorphically on-chain.
          </p>
        </div>
        <span className="pill pill-blue">Step 1 · Create</span>
      </div>

      {adminAddress && account && !isAdmin ? (
        <div className="alert alert-warn">
          Connected wallet ({shortAddr(account, 6)}) is not the contract admin (
          {shortAddr(adminAddress, 6)}). Only the admin can open disputes on this deployed Primus
          contract.
        </div>
      ) : null}

      <div className="field-grid">
        <label className="field field-wide">
          <span>Deal name / ID</span>
          <input
            value={dealLabel}
            onChange={(e) => setDealLabel(e.target.value)}
            placeholder="e.g. Deal #001 — Website redesign"
            maxLength={80}
          />
          <small className="hint">Hashed on-chain into a bytes32 deal ID (or paste a 0x… 32-byte ID).</small>
        </label>

        <label className="field field-wide">
          <span>Juror wallets (one per line or comma-separated)</span>
          <textarea
            value={jurorsText}
            onChange={(e) => setJurorsText(e.target.value)}
            rows={3}
            placeholder={"0x1111…\n0x2222…\n0x3333…"}
            spellCheck={false}
          />
          <div className="inline-actions">
            <button type="button" className="btn btn-ghost btn-small" onClick={addMyWallet}>
              + Add my connected wallet
            </button>
            {account ? <span className="mono muted small">{shortAddr(account, 6)}</span> : null}
          </div>
        </label>

        <label className="field">
          <span>Voting window (seconds)</span>
          <input
            type="number"
            min={30}
            max={604800}
            value={votingSeconds}
            onChange={(e) => setVotingSeconds(Number(e.target.value))}
          />
          <small className="hint">Jurors submit FHE-encrypted votes before this deadline.</small>
        </label>

        <label className="field">
          <span>Quorum (votes needed)</span>
          <input
            type="number"
            min={1}
            max={50}
            value={quorum}
            onChange={(e) => setQuorum(Number(e.target.value))}
          />
          <small className="hint">Minimum valid votes required to finalize.</small>
        </label>

        <div className="field field-wide">
          <span>Quick presets</span>
          <div className="preset-row">
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => setVotingSeconds(120)}
            >
              Demo · 2m
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-small"
              onClick={() => setVotingSeconds(3600)}
            >
              Standard · 1h
            </button>
          </div>
          <small className="hint">Admin pays a small tBNB FHE fee (~0.00001 tBNB) on creation.</small>
        </div>
      </div>

      {formError ? <div className="alert alert-error">{formError}</div> : null}

      <div className="form-footer">
        <span className="muted small">Chain 97 · ConfidentialVotingPrimus</span>
        <button type="submit" className="btn btn-primary" disabled={busy || !account || !walletReady}>
          {busy
            ? "Creating dispute…"
            : !account
              ? "Connect wallet to create"
              : !walletReady
                ? "Switch wallet to chain 97 first"
                : "Create FHE dispute"}
        </button>
      </div>
    </form>
  );
}
