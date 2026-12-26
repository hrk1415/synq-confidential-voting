import { ethers } from "ethers";
import { VOTING_ABI } from "./abi";

export const CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID || 97);
export const CONTRACT_ADDRESS =
  process.env.NEXT_PUBLIC_CONTRACT_ADDRESS || "0x7139b86490ff9288417BBbc3eeE451E25b742445";
export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
export const EXPLORER_URL = "https://testnet.bscscan.com";
export const DEPLOY_BLOCK = 149547968;
export const CREATE_DISPUTE_FEE = ethers.parseEther("0.00001");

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

export type Phase = "open" | "closed" | "finalized";
export type ToastKind = "success" | "error" | "info";

export type Dispute = {
  id: number;
  dealId: string;
  creator: string;
  deadline: number;
  quorum: number;
  voteCount: number;
  status: number; // 0 = Open, 1 = Closed, 2 = Finalized
  outcome: number;
  tallyHandles: [string, string, string];
  finalTallies: [number, number, number];
  jurors: string[];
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

export function getPhase(d: Dispute): Phase {
  if (d.status === 2) return "finalized";
  if (d.status === 1) return "closed";
  return "open";
}

export function outcomeName(outcome: number): string {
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
  const msg = e?.shortMessage || e?.reason || e?.message || "";
  if (msg.toLowerCase().includes("insufficient funds for gas * price + value")) {
    return "Primus Jazz relayer on BNB Testnet 97 is currently out of gas funds, so encrypt/publicDecrypt cannot complete yet.";
  }
  if (msg) return msg;
  return "Transaction failed";
}
