"use client";

import { useState } from "react";
import type { Dispute } from "@/lib/voting";

type Props = {
  dispute: Dispute;
  phase: string;
  chainNow: number;
};

export default function AiExplainer({ dispute, phase, chainNow }: Props) {
  const [language, setLanguage] = useState<"bn" | "en">("bn");
  const [summary, setSummary] = useState("");
  const [meta, setMeta] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function explain() {
    setLoading(true);
    setError("");
    setSummary("");
    try {
      const res = await fetch("/api/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          language,
          dispute: {
            disputeId: dispute.id,
            dealId: dispute.dealId,
            creator: dispute.creator,
            status: phase,
            quorum: dispute.quorum,
            jurorsCount: dispute.jurors.length,
            commitDeadline: dispute.deadline,
            revealDeadline: dispute.deadline,
            commitCount: dispute.voteCount,
            revealCount: dispute.status === 2 ? dispute.voteCount : 0,
            releaseVotes: dispute.finalTallies[0],
            refundVotes: dispute.finalTallies[1],
            splitVotes: dispute.finalTallies[2],
            finalized: dispute.status === 2,
            cancelled: false,
            outcome: dispute.outcome,
            currentTime: chainNow,
          },
        }),
      });
      const raw = await res.text();
      let data: { summary?: string; model?: string; error?: string } = {};
      try {
        data = JSON.parse(raw) as typeof data;
      } catch {
        setError(`AI endpoint returned an unexpected response (${res.status}).`);
        return;
      }
      if (!res.ok) {
        setError(data.error || `Request failed (${res.status})`);
        return;
      }
      if (!data.summary) {
        setError("AI returned an empty explanation. Please try again.");
        return;
      }
      setSummary(data.summary);
      setMeta(data.model ? `Model: ${data.model}` : "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reach /api/explain");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="ai-box">
      <div className="ai-head">
        <div>
          <div className="ai-title">
            <span className="sparkle">✦</span> AI dispute briefing
            <span className="ai-powered">Beta</span>
          </div>
          <p className="muted small">
            Sends only public on-chain data (never your encrypted FHE vote) to generate a neutral
            status explanation.
          </p>
        </div>
        <button type="button" className="btn btn-ai btn-small" onClick={explain} disabled={loading}>
          {loading ? "Thinking…" : "Explain with AI"}
        </button>
      </div>

      <div className="ai-controls">
        <span className="muted small">Response language:</span>
        <div className="segmented">
          <button
            type="button"
            className={language === "bn" ? "active" : ""}
            onClick={() => {
              setLanguage("bn");
              setSummary("");
              setMeta("");
              setError("");
            }}
          >
            বাংলা
          </button>
          <button
            type="button"
            className={language === "en" ? "active" : ""}
            onClick={() => {
              setLanguage("en");
              setSummary("");
              setMeta("");
              setError("");
            }}
          >
            English
          </button>
        </div>
      </div>

      {error ? <div className="alert alert-error">{error}</div> : null}

      {summary ? (
        <div className="ai-result">
          <div className="ai-summary">{summary}</div>
          {meta ? <div className="muted small ai-meta">{meta}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
