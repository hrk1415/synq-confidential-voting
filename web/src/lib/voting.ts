import { ethers } from "ethers";
import { VOTING_ABI } from "./abi";

export const CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID || 97);
export const CONTRACT_ADDRESS =
  process.env.NEXT_PUBLIC_CONTRACT_ADDRESS || "0x46d23ebEC1153B0905401e9a7e45B9be44301C0d";
export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
export const EXPLORER_URL = "https://testnet.bscscan.com";

export const CHOICES = [
  {
    value: 0,
    label: "Release to Freelancer",
    short: "Release",
    description: "Pay the freelancer in full.",
    tone: "emerald",
  },
  {
    value: 1,
    label: "Refund Client",
    short: "Refund",
    description: "Return the disputed funds to the client.",
    tone: "rose",
  },
  {
    value: 2,
    label: "Split",
    short: "Split",
    description: "Split the disputed amount between both sides.",
    tone: "amber",
  },
] as const;

export const OUTCOME_NAMES = ["No outcome", "Release to Freelancer", "Refund Client", "Split"] as const;

export type Phase = "commit" | "reveal" | "finalize" | "finalized" | "cancelled";
export type ToastKind = "success" | "error" | "info";

export type Dispute = {
  id: number;
  dealId: string;
  creator: string;
  commitDeadline: number;
  revealDeadline: number;
  quorum: number;
  commitCount: number;
  revealCount: number;
  releaseVotes: number;
  refundVotes: number;
  splitVotes: number;
  finalized: boolean;
  cancelled: boolean;
  outcome: number;
  jurors: string[];
};

export type Ballot = {
  commitment: string;
  committed: boolean;
  revealed: boolean;
  choice: number;
};

export type SavedVote = {
  disputeId: number;
  contract: string;
  juror: string;
  choice: number;
  salt: string;
  commitment: string;
  savedAt: string;
};

export function getReadProvider() {
  return new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
}

export function getReadContract(provider: ethers.ContractRunner) {
  return new ethers.Contract(CONTRACT_ADDRESS, VOTING_ABI, provider);
}

export function getWriteContract(signer: ethers.Signer) {
  return new ethers.Contract(CONTRACT_ADDRESS, VOTING_ABI, signer);
}

export function getPhase(d: Dispute, now: number): Phase {
  if (d.cancelled) return "cancelled";
  if (d.finalized) return "finalized";
  if (now < d.commitDeadline) return "commit";
  if (now <= d.revealDeadline) return "reveal";
  return "finalize";
}

export function outcomeName(outcome: number, cancelled = false): string {
  if (cancelled) return "Cancelled (quorum not met)";
  return OUTCOME_NAMES[outcome] ?? "Unknown";
}

export function choiceLabel(choice: number): string {
  return CHOICES.find((c) => c.value === choice)?.label ?? "Unknown";
}

export function shortAddr(address: string, chars = 4): string {
  if (!address) return "";
  return `${address.slice(0, 2 + chars)}…${address.slice(-chars)}`;
}

export function formatCountdown(seconds: number): string {
  if (seconds <= 0) return "0s";
  const s = Math.floor(seconds);
  if (s >= 3600) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}m`;
  }
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}m ${r.toString().padStart(2, "0")}s`;
  }
  return `${s}s`;
}

export function formatDateTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function computeCommitmentLocal(disputeId: number, juror: string, choice: number, salt: string): string {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  return ethers.keccak256(
    coder.encode(
      ["uint256", "address", "uint8", "bytes32"],
      [BigInt(disputeId), juror, choice, salt]
    )
  );
}

export function savedVoteKey(disputeId: number, juror: string): string {
  return `synq-sealed-vote:${CHAIN_ID}:${CONTRACT_ADDRESS.toLowerCase()}:${disputeId}:${juror.toLowerCase()}`;
}

export function explorerTx(hash: string): string {
  return `${EXPLORER_URL}/tx/${hash}`;
}

export function explorerAddress(address: string): string {
  return `${EXPLORER_URL}/address/${address}`;
}

export function friendlyError(err: unknown): string {
  const e = err as {
    data?: unknown;
    info?: { error?: { data?: unknown } };
    error?: { data?: unknown };
    shortMessage?: string;
    reason?: string;
    message?: string;
  };
  const candidates = [e?.data, e?.info?.error?.data, e?.error?.data];
  for (const data of candidates) {
    if (typeof data === "string" && data.startsWith("0x")) {
      try {
        const iface = new ethers.Interface(VOTING_ABI);
        const parsed = iface.parseError(data);
        if (parsed) {
          const args = parsed.args.length ? `(${Array.from(parsed.args).map(String).join(", ")})` : "";
          return `${parsed.name}${args}`;
        }
      } catch {
        // keep looking
      }
    }
  }
  if (e?.shortMessage) return e.shortMessage;
  if (e?.reason) return e.reason;
  if (e?.message) return e.message;
  return "Transaction failed";
}
