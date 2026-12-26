import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_BODY_BYTES = 8_000;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;

const PHASES = new Set(["open", "closed", "finalized", "commit", "reveal", "finalize", "cancelled"]);
const OUTCOME_LABELS = ["No outcome", "Release to Freelancer", "Refund Client", "Split"];
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES32 = /^0x[0-9a-fA-F]{64}$/;

type RateBucket = { count: number; resetAt: number };
const rateGlobal = globalThis as typeof globalThis & {
  __synqExplainRate?: Map<string, RateBucket>;
};
const rateBuckets = (rateGlobal.__synqExplainRate ??= new Map<string, RateBucket>());

function getClientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const ip = forwarded?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "local";
  return ip.slice(0, 64);
}

function checkRateLimit(key: string): { allowed: boolean; retryAfter: number } {
  const now = Date.now();
  if (rateBuckets.size > 2_000) {
    for (const [k, bucket] of rateBuckets) {
      if (bucket.resetAt <= now) rateBuckets.delete(k);
    }
  }
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return { allowed: true, retryAfter: 0 };
  }
  if (bucket.count >= RATE_LIMIT) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  bucket.count += 1;
  return { allowed: true, retryAfter: 0 };
}

function intInRange(value: unknown, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : 0;
}

function isoFromUnix(seconds: number): string | null {
  if (seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Whitelist only public on-chain fields. Client-side choice/salt secrets are
 * never part of this payload, and arbitrary caller strings are dropped unless
 * they match the exact on-chain format.
 */
function sanitizeDispute(input: Record<string, unknown>) {
  const seconds = (value: unknown) => intInRange(value, 0, 10_000_000_000);
  const count = (value: unknown) => intInRange(value, 0, 1_000_000);

  const status = typeof input.status === "string" && PHASES.has(input.status) ? input.status : "unknown";
  const cancelled = input.cancelled === true;
  const finalized = input.finalized === true;
  const outcomeCode = intInRange(input.outcome, 0, 3);
  const outcomeLabel = cancelled ? "Cancelled (quorum not met)" : OUTCOME_LABELS[outcomeCode];

  const dealId = typeof input.dealId === "string" && HEX_BYTES32.test(input.dealId) ? input.dealId : "";
  const creator =
    typeof input.creator === "string" && HEX_ADDRESS.test(input.creator) ? input.creator : "";

  const commitDeadline = seconds(input.commitDeadline ?? input.deadline);
  const revealDeadline = seconds(input.revealDeadline ?? input.deadline);
  const currentChainTime = seconds(input.currentTime);

  const data = {
    disputeId: intInRange(input.disputeId, 0, 1_000_000_000),
    dealId,
    creator,
    phase: status,
    jurorsCount: count(input.jurorsCount),
    quorum: count(input.quorum),
    commitDeadlineUnix: commitDeadline,
    revealDeadlineUnix: revealDeadline,
    commitDeadlineIso: isoFromUnix(commitDeadline),
    revealDeadlineIso: isoFromUnix(revealDeadline),
    currentChainTimeUnix: currentChainTime,
    currentChainTimeIso: isoFromUnix(currentChainTime),
    commitCount: count(input.commitCount),
    revealCount: count(input.revealCount),
    tallies: {
      releaseToFreelancer: count(input.releaseVotes),
      refundClient: count(input.refundVotes),
      split: count(input.splitVotes),
    },
    finalized,
    cancelled,
    outcomeCode,
    outcomeLabel,
  };

  const revealVotes =
    data.tallies.releaseToFreelancer + data.tallies.refundClient + data.tallies.split;
  return { ...data, totalRevealedVotes: revealVotes };
}

export async function POST(request: Request) {
  try {
    const limit = checkRateLimit(getClientKey(request));
    if (!limit.allowed) {
      return NextResponse.json(
        { error: `Too many AI briefing requests. Try again in ${limit.retryAfter}s.` },
        { status: 429, headers: { "Retry-After": String(limit.retryAfter), "Cache-Control": "no-store" } }
      );
    }

    const declaredLength = Number(request.headers.get("content-length") || 0);
    if (declaredLength > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "Request body is too large." }, { status: 413 });
    }

    let raw: string;
    try {
      raw = await request.text();
    } catch {
      return NextResponse.json({ error: "Could not read the request body." }, { status: 400 });
    }
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
      return NextResponse.json({ error: "Request body is too large." }, { status: 413 });
    }

    let body: { language?: unknown; dispute?: unknown };
    try {
      body = JSON.parse(raw) as { language?: unknown; dispute?: unknown };
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    if (
      !body ||
      typeof body !== "object" ||
      !body.dispute ||
      typeof body.dispute !== "object" ||
      Array.isArray(body.dispute)
    ) {
      return NextResponse.json({ error: "Missing dispute payload." }, { status: 400 });
    }

    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
      return NextResponse.json(
        {
          error:
            "GROQ_API_KEY is not configured. Add it in Vercel (Project → Settings → Environment Variables) or in web/.env.local.",
        },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }

    const language = body.language === "en" ? "English" : "Bangla (Bengali)";
    const data = sanitizeDispute(body.dispute as Record<string, unknown>);

    const systemPrompt = [
      "You are Synq's dispute-resolution assistant.",
      "Explain the sealed-vote dispute status and result clearly, accurately, and neutrally.",
      "The voting mechanism is commit-reveal: jurors submit a hidden commitment hash first, then reveal choice + salt after the commit deadline; the contract tallies revealed votes and finalizes a strict-plurality outcome (ties fall back to Split).",
      "Never claim to know how any individual juror voted before reveal; do not speculate about identities or hidden choices.",
      "Phase codes: commit = collecting sealed commitments; reveal = jurors revealing committed votes; finalize = reveal window closed and outcome awaits finalization (or cancellation if quorum is short); finalized = outcome recorded on-chain; cancelled = quorum was not met and the creator cancelled.",
      "Outcome codes: 1 = Release to Freelancer, 2 = Refund Client, 3 = Split, 0 = none/cancelled.",
      "The supplied JSON contains only public on-chain fields. Use the ISO timestamps to describe deadlines in plain language; do not invent dates, amounts, or facts that are not in the JSON.",
      "Explain what the current tallies/outcome mean, how quorum is going, and what happens next.",
      "Use short paragraphs or bullet points. Keep it under 170 words.",
      `Always respond in ${language}.`,
    ].join(" ");

    const models = Array.from(
      new Set(
        [
          process.env.GROQ_MODEL?.trim(),
          "openai/gpt-oss-120b",
          "llama-3.3-70b-versatile",
          "openai/gpt-oss-20b",
          "llama-3.1-8b-instant",
        ].filter((m): m is string => Boolean(m))
      )
    );

    let lastError = "Groq API request failed";
    let lastStatus = 502;

    for (const model of models) {
      const groqRes = await fetch(GROQ_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_tokens: 500,
          messages: [
            { role: "system", content: systemPrompt },
            {
              role: "user",
              content: `Public on-chain dispute data (JSON):\n${JSON.stringify(data, null, 2)}\n\nWrite the AI dispute briefing now.`,
            },
          ],
        }),
        signal: AbortSignal.timeout(25_000),
        cache: "no-store",
      });

      const rawResponse = await groqRes.text();
      if (!groqRes.ok) {
        let detail = rawResponse.slice(0, 240);
        try {
          const parsedError = JSON.parse(rawResponse) as { error?: { message?: string } };
          detail = parsedError?.error?.message || detail;
        } catch {
          // keep the short raw snippet
        }
        lastError = `Groq API error (${groqRes.status}): ${detail}`;
        lastStatus = 502;
        // Try the next candidate model when this model is unavailable / decommissioned.
        if (groqRes.status === 400 || groqRes.status === 404) continue;
        break;
      }

      let parsed: {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
      };
      try {
        parsed = JSON.parse(rawResponse);
      } catch {
        lastError = "Groq returned a non-JSON response.";
        lastStatus = 502;
        break;
      }

      const summary = parsed?.choices?.[0]?.message?.content;
      if (!summary || typeof summary !== "string" || !summary.trim()) {
        lastError = "Groq returned an empty response.";
        lastStatus = 502;
        break;
      }

      return NextResponse.json(
        { summary: summary.trim(), model: parsed.model || model },
        { headers: { "Cache-Control": "no-store" } }
      );
    }

    return NextResponse.json({ error: lastError }, { status: lastStatus });
  } catch (err: unknown) {
    const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    console.error("[/api/explain] error:", err instanceof Error ? err.message : "Unknown error");
    return NextResponse.json(
      {
        error: isTimeout
          ? "The AI service timed out. Please try again."
          : "AI explanation failed unexpectedly. Please try again.",
      },
      { status: isTimeout ? 504 : 500 }
    );
  }
}
