"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ethers } from "ethers";
import CreateDisputeForm, { type CreateDisputeInput } from "./CreateDisputeForm";
import DisputeCard from "./DisputeCard";
import {
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  FilePlusIcon,
  HelpCircleIcon,
  LockIcon,
  LogOutIcon,
  MenuIcon,
  RefreshIcon,
  ScaleIcon,
  SearchIcon,
  SparklesIcon,
  UserIcon,
  WalletIcon,
} from "./icons";
import {
  CHAIN_ID,
  CONTRACT_ADDRESS,
  CREATE_DISPUTE_FEE,
  DEPLOY_BLOCK,
  EXPLORER_URL,
  RPC_URL,
  explorerAddress,
  friendlyError,
  getPhase,
  getReadContract,
  getReadProvider,
  getWriteContract,
  shortAddr,
  type Dispute,
  type ToastKind,
} from "@/lib/voting";

type Eth = NonNullable<Window["ethereum"]>;

const NAV_ITEMS = [
  { id: "disputes", label: "Disputes", href: "#disputes", Icon: ScaleIcon },
  { id: "create", label: "New dispute", href: "#create", Icon: FilePlusIcon },
  { id: "how", label: "How it works", href: "#how", Icon: HelpCircleIcon },
  { id: "ai", label: "AI briefing", href: "#ai", Icon: SparklesIcon },
] as const;

async function switchToBnbTestnet(eth: Eth) {
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
  } catch (err) {
    const e = err as { code?: number; message?: string; data?: { originalError?: { code?: number } } };
    const code = e?.code ?? e?.data?.originalError?.code;
    const msg = (e?.message || "").toLowerCase();
    if (code === 4902 || msg.includes("unrecognized chain") || msg.includes("not added")) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: "0x61",
            chainName: "BNB Smart Chain Testnet",
            rpcUrls: [RPC_URL],
            nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
            blockExplorerUrls: [EXPLORER_URL],
          },
        ],
      });
      try {
        await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
      } catch {
        // some wallets switch automatically after adding
      }
    } else {
      throw err;
    }
  }
}

export default function VotingApp() {
  const provider = useMemo(() => getReadProvider(), []);
  const readContract = useMemo(() => getReadContract(provider), [provider]);

  const [disputes, setDisputes] = useState<Dispute[]>([]);
  const [totalDisputes, setTotalDisputes] = useState<number>(0);
  const [adminAddress, setAdminAddress] = useState<string>("");
  const [chainNow, setChainNow] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [activeNav, setActiveNav] = useState<string>("disputes");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [walletMenuOpen, setWalletMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [balance, setBalance] = useState("");

  const [account, setAccount] = useState("");
  const [signer, setSigner] = useState<ethers.Signer | null>(null);
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
  const [walletBusy, setWalletBusy] = useState(false);
  const [creating, setCreating] = useState(false);

  const [toast, setToast] = useState<{ id: number; kind: ToastKind; message: string } | null>(null);
  const toastTimer = useRef<number | null>(null);

  const notify = useCallback((kind: ToastKind, message: string) => {
    const id = Date.now() + Math.random();
    setToast({ id, kind, message });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(
      () => {
        setToast((prev) => (prev && prev.id === id ? null : prev));
      },
      kind === "error" ? 8000 : 5000
    );
  }, []);

  const refresh = useCallback(
    async (silent = true) => {
      try {
        const [block, countRaw, contractAdmin] = await Promise.all([
          provider.getBlock("latest"),
          readContract.disputeCount(),
          readContract.admin().catch(() => ""),
        ]);
        const latestBlock = block ? Number(block.number) : 0;
        const ts = block ? Number(block.timestamp) : Math.floor(Date.now() / 1000);
        setChainNow(ts);
        if (contractAdmin) setAdminAddress(String(contractAdmin));

        const count = Number(countRaw);
        setTotalDisputes(count);

        // Best-effort lookup of creator + jurors from DisputeCreated logs (public RPCs may cap range).
        const metaById = new Map<number, { creator: string; jurors: string[] }>();
        if (count > 0 && latestBlock > 0) {
          try {
            const fromBlock = Math.max(DEPLOY_BLOCK, latestBlock - 45_000);
            const logs = await readContract.queryFilter(
              readContract.filters.DisputeCreated(),
              fromBlock,
              latestBlock
            );
            for (const log of logs) {
              const parsed = "args" in log ? log.args : null;
              if (!parsed) continue;
              metaById.set(Number(parsed.disputeId), {
                creator: String(parsed.creator),
                jurors: Array.from(parsed.jurors as string[]),
              });
            }
          } catch {
            // Public RPC rejected wide eth_getLogs; card still works via isJuror/hasVoted.
          }
        }

        const ids: number[] = [];
        for (let i = count - 1; i >= Math.max(0, count - 12); i--) ids.push(i);

        const list = await Promise.all(
          ids.map(async (id): Promise<Dispute> => {
            const d = await readContract.getDispute(id);
            const meta = metaById.get(id);
            return {
              id,
              dealId: d.dealId,
              creator: meta?.creator ?? "",
              deadline: Number(d.deadline),
              quorum: Number(d.quorum),
              voteCount: Number(d.voteCount),
              status: Number(d.status),
              outcome: Number(d.outcome),
              tallyHandles: [
                String(d.tallyHandles[0]),
                String(d.tallyHandles[1]),
                String(d.tallyHandles[2]),
              ],
              finalTallies: [
                Number(d.finalTallies[0]),
                Number(d.finalTallies[1]),
                Number(d.finalTallies[2]),
              ],
              jurors: meta?.jurors ?? [],
            };
          })
        );
        setDisputes(list);
        setLoadError("");
      } catch (err) {
        setLoadError(friendlyError(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [provider, readContract]
  );

  useEffect(() => {
    refresh(false);
    const interval = window.setInterval(() => {
      refresh(true);
    }, 7000);
    return () => window.clearInterval(interval);
  }, [refresh]);

  const syncWallet = useCallback(
    async (requestAccess: boolean) => {
      const eth = window.ethereum as Eth | undefined;
      if (!eth) {
        if (requestAccess) {
          notify("error", "No browser wallet found. Install MetaMask (or another EVM wallet) and refresh.");
        }
        return;
      }
      setWalletBusy(true);
      try {
        if (requestAccess) {
          await eth.request({ method: "eth_requestAccounts" });
        }
        const accounts = (await eth.request({ method: "eth_accounts" })) as string[];
        if (!accounts || accounts.length === 0) {
          setAccount("");
          setSigner(null);
          setWalletChainId(null);
          setWalletMenuOpen(false);
          return;
        }
        let chainHex = (await eth.request({ method: "eth_chainId" })) as string;
        let chainId = Number(chainHex);

        if (chainId !== CHAIN_ID) {
          if (!requestAccess) {
            setAccount(ethers.getAddress(accounts[0]));
            setSigner(null);
            setWalletChainId(chainId);
            return;
          }
          await switchToBnbTestnet(eth);
          chainHex = (await eth.request({ method: "eth_chainId" })) as string;
          chainId = Number(chainHex);
          if (chainId !== CHAIN_ID) {
            notify("error", `Please switch your wallet to BNB Smart Chain Testnet (chain ${CHAIN_ID}).`);
            setAccount(ethers.getAddress(accounts[0]));
            setSigner(null);
            setWalletChainId(chainId);
            return;
          }
        }

        const browserProvider = new ethers.BrowserProvider(eth);
        const nextSigner = await browserProvider.getSigner(accounts[0]);
        setAccount(await nextSigner.getAddress());
        setSigner(nextSigner);
        setWalletChainId(chainId);
        if (requestAccess) notify("success", "Wallet connected on BNB Testnet 97.");
      } catch (err) {
        notify("error", friendlyError(err));
      } finally {
        setWalletBusy(false);
      }
    },
    [notify]
  );

  const connect = useCallback(() => {
    setWalletMenuOpen(false);
    syncWallet(true);
  }, [syncWallet]);

  useEffect(() => {
    if (!account) {
      setBalance("");
      return;
    }
    let cancelled = false;
    provider
      .getBalance(account)
      .then((wei) => {
        if (!cancelled) setBalance(Number(ethers.formatEther(wei)).toFixed(4));
      })
      .catch(() => {
        if (!cancelled) setBalance("");
      });
    return () => {
      cancelled = true;
    };
  }, [account, provider, chainNow]);

  const disconnect = useCallback(() => {
    setWalletMenuOpen(false);
    setAccount("");
    setSigner(null);
    setWalletChainId(null);
    setBalance("");
    notify("info", "Wallet disconnected from this app.");
  }, [notify]);

  const copyAddress = useCallback(async () => {
    if (!account) return;
    try {
      await navigator.clipboard.writeText(account);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
      notify("success", "Wallet address copied.");
    } catch {
      notify("error", "Could not copy the address from this browser.");
    }
  }, [account, notify]);

  useEffect(() => {
    if (!walletMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setWalletMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [walletMenuOpen]);

  useEffect(() => {
    const eth = window.ethereum as Eth | undefined;
    syncWallet(false);
    if (!eth?.on) return;
    const onAccounts = () => {
      syncWallet(false);
    };
    const onChain = () => {
      syncWallet(false);
      refresh(true);
    };
    eth.on("accountsChanged", onAccounts);
    eth.on("chainChanged", onChain);
    return () => {
      eth.removeListener?.("accountsChanged", onAccounts);
      eth.removeListener?.("chainChanged", onChain);
    };
  }, [syncWallet, refresh]);

  async function handleCreate(input: CreateDisputeInput): Promise<boolean> {
    if (!signer) {
      notify("info", "Connect your wallet first.");
      return false;
    }
    setCreating(true);
    try {
      const block = await provider.getBlock("latest");
      const ts = block ? Number(block.timestamp) : Math.floor(Date.now() / 1000);
      const dealId = /^0x[0-9a-fA-F]{64}$/.test(input.dealLabel)
        ? input.dealLabel
        : ethers.id(input.dealLabel);
      const deadline = ts + input.votingSeconds;
      const write = getWriteContract(signer);
      const tx = await write.createDispute(dealId, input.jurors, deadline, input.quorum, {
        value: CREATE_DISPUTE_FEE,
      });
      notify("info", `Creating FHE dispute… tx ${tx.hash.slice(0, 12)}…`);
      const receipt = await tx.wait();
      if (receipt && receipt.status === 0) throw new Error("createDispute reverted on-chain");
      notify("success", "FHE dispute opened on-chain. Share it with your jurors.");
      await refresh(true);
      return true;
    } catch (err) {
      notify("error", friendlyError(err));
      return false;
    } finally {
      setCreating(false);
    }
  }

  const activeCount = disputes.filter((d) => {
    const p = getPhase(d);
    return p === "open" || p === "closed";
  }).length;
  const finalizedCount = disputes.filter((d) => getPhase(d) === "finalized").length;

  return (
    <div className="app-shell" id="top">
      <button
        type="button"
        className="mobile-nav-toggle"
        aria-label={mobileNavOpen ? "Close navigation menu" : "Open navigation menu"}
        aria-expanded={mobileNavOpen}
        onClick={() => setMobileNavOpen((open) => !open)}
      >
        {mobileNavOpen ? <CloseIcon size={20} /> : <MenuIcon size={20} />}
      </button>
      {mobileNavOpen ? (
        <div
          className="rail-backdrop"
          aria-hidden="true"
          onClick={() => setMobileNavOpen(false)}
        />
      ) : null}

      <aside className={`rail ${mobileNavOpen ? "open" : ""}`} aria-label="Primary">
        <div className="rail-head">
          <a
            href="#top"
            className="rail-logo"
            aria-label="Synq home"
            title="Synq"
            onClick={() => setMobileNavOpen(false)}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/synq-logo.png" alt="Synq" width={36} height={36} />
            <span className="rail-wordmark">Synq</span>
          </a>
        </div>
        <nav className="rail-nav" aria-label="Sections">
          {NAV_ITEMS.map((item) => {
            const Icon = item.Icon;
            const active = activeNav === item.id;
            return (
              <a
                key={item.id}
                href={item.href}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? "true" : undefined}
                className={`rail-link ${active ? "active" : ""}`}
                onClick={(e) => {
                  setActiveNav(item.id);
                  setMobileNavOpen(false);
                  (e.currentTarget as HTMLElement).blur();
                }}
              >
                <Icon size={24} />
                <span className="rail-label">{item.label}</span>
              </a>
            );
          })}
        </nav>
        <div className="rail-bottom">
          {account ? (
            <div className="rail-identity" title={account}>
              <span className="rail-avatar">{account.slice(2, 3)}</span>
              <span className="rail-id-copy">
                <b>{shortAddr(account, 4)}</b>
                <small>BNB Testnet 97</small>
              </span>
            </div>
          ) : (
            <button
              type="button"
              className="rail-identity"
              title="Connect wallet"
              aria-label="Connect wallet"
              onClick={connect}
              disabled={walletBusy}
            >
              <span className="rail-avatar rail-avatar-off">
                <UserIcon size={20} />
              </span>
              <span className="rail-id-copy">
                <b>Guest User</b>
                <small>Connect wallet</small>
              </span>
            </button>
          )}
        </div>
      </aside>

      <div className="content">
        <header className="app-header">
          <div className="header-title">
            <div>
              <div className="title-row">
                <h1 className="page-title">Confidential FHE Voting</h1>
                <div className="help-wrap">
                  <a href="#how" className="help-dot" aria-label="About Primus FHE dispute voting">
                    ?
                  </a>
                  <div className="help-tip" role="tooltip">
                    Jurors encrypt their vote client-side via Primus FHETransform. Tallies are
                    computed homomorphically on-chain and decrypted only after voting closes via KMS.
                  </div>
                </div>
              </div>
              <p className="header-sub">Primus FHETransform · homomorphic on-chain jury</p>
            </div>
          </div>
          <div className="top-actions">
            <a
              className="network-badge"
              href={explorerAddress(CONTRACT_ADDRESS)}
              target="_blank"
              rel="noreferrer"
              title="View contract on BscScan"
            >
              <i className="dot" /> BNB Testnet · 97
            </a>
            <div className="wallet-wrap">
              {account ? (
                walletChainId === CHAIN_ID ? (
                  <button
                    type="button"
                    className="wallet-pill"
                    onClick={() => setWalletMenuOpen((open) => !open)}
                    aria-haspopup="menu"
                    aria-expanded={walletMenuOpen}
                    title={account}
                  >
                    <span className="wallet-pill-balance mono">
                      {balance ? `${balance} tBNB` : "… tBNB"}
                    </span>
                    <span className="wallet-pill-sep" aria-hidden="true">
                      |
                    </span>
                    <span className="wallet-pill-addr mono">{shortAddr(account, 4)}</span>
                    <ChevronDownIcon
                      size={15}
                      className={`wallet-chevron ${walletMenuOpen ? "open" : ""}`}
                    />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="wallet-pill"
                    onClick={connect}
                    disabled={walletBusy}
                    title="Switch wallet to BNB Smart Chain Testnet (chain 97)"
                  >
                    <i className="wallet-dot warn" />
                    <span>Switch to chain 97</span>
                  </button>
                )
              ) : (
                <button className="btn btn-primary" onClick={connect} disabled={walletBusy}>
                  {walletBusy ? <span className="btn-spinner" /> : <WalletIcon size={16} />}
                  <span>{walletBusy ? "Connecting…" : "Connect Wallet"}</span>
                </button>
              )}

              {walletMenuOpen && account ? (
                <>
                  <div
                    className="wallet-backdrop"
                    aria-hidden="true"
                    onClick={() => setWalletMenuOpen(false)}
                  />
                  <div className="wallet-menu" role="menu">
                    <div className="wallet-menu-head">
                      <span className="wallet-menu-avatar">{account.slice(2, 3)}</span>
                      <div className="wallet-menu-id">
                        <b>Connected</b>
                        <small>
                          <i className="dot" /> BNB Smart Chain Testnet · 97
                        </small>
                      </div>
                    </div>
                    <div className="wallet-menu-addr">
                      <span className="mono wrap small">{account}</span>
                      <button
                        type="button"
                        className="wallet-menu-copy"
                        onClick={copyAddress}
                        title="Copy address"
                        aria-label="Copy full wallet address"
                      >
                        {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
                      </button>
                    </div>
                    <div className="wallet-menu-actions">
                      <a
                        className="btn btn-primary btn-small"
                        href={explorerAddress(account)}
                        target="_blank"
                        rel="noreferrer"
                        onClick={() => setWalletMenuOpen(false)}
                      >
                        View on BscScan ↗
                      </a>
                      <button type="button" className="btn btn-ghost btn-small" onClick={disconnect}>
                        <LogOutIcon size={14} />
                        Disconnect
                      </button>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </header>

        <main className="page">
          <section className="hero">
            <div className="hero-copy">
              <span className="eyebrow">SYNQ · PRIMUS FHE DISPUTE RESOLUTION</span>
              <h2>
                Encrypted jury votes.
                <br />
                <span className="gradient-text">Homomorphic on-chain outcome.</span>
              </h2>
              <p className="hero-sub">
                Jurors encrypt their choice locally with Primus FHETransform SDK. Tallies are
                computed on encrypted ciphertexts by Primus FHEExecutor and unlocked via KMS proof
                only after voting closes.
              </p>
              <div className="hero-actions">
                <a href="#create" className="btn btn-primary">
                  Open a dispute
                </a>
                <a href="#disputes" className="btn btn-ghost">
                  View live disputes
                </a>
              </div>
              <div className="contract-line">
                <span className="muted small">Primus Contract</span>
                <a
                  className="mono small"
                  href={explorerAddress(CONTRACT_ADDRESS)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {shortAddr(CONTRACT_ADDRESS, 6)} ↗
                </a>
              </div>
            </div>

            <div className="hero-panel">
              <div className="stat-grid">
                <div className="stat-card">
                  <span className="stat-num">{totalDisputes}</span>
                  <span className="stat-label">Disputes on-chain</span>
                </div>
                <div className="stat-card">
                  <span className="stat-num">{activeCount}</span>
                  <span className="stat-label">Active now</span>
                </div>
                <div className="stat-card">
                  <span className="stat-num">{finalizedCount}</span>
                  <span className="stat-label">Finalized</span>
                </div>
              </div>
              <div className="flow-card">
                <div className="flow-step">
                  <span className="flow-num">1</span>
                  <div>
                    <b>Encrypt & Vote</b>
                    <p className="muted small">Juror encrypts choice via Primus SDK; FHEExecutor tallies.</p>
                  </div>
                </div>
                <div className="flow-arrow">→</div>
                <div className="flow-step">
                  <span className="flow-num">2</span>
                  <div>
                    <b>Close & ACL</b>
                    <p className="muted small">Marks tally handles publicly decryptable on Primus ACL.</p>
                  </div>
                </div>
                <div className="flow-arrow">→</div>
                <div className="flow-step">
                  <span className="flow-num">3</span>
                  <div>
                    <b>KMS Finalize</b>
                    <p className="muted small">Verifies KMS proof on-chain; strict plurality wins.</p>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section id="disputes" className="section">
            <div className="section-head">
              <div>
                <span className="section-kicker">LIVE ON-CHAIN</span>
                <h2>Disputes</h2>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-small"
                onClick={() => refresh(false)}
                disabled={loading}
              >
                <RefreshIcon size={15} />
                Refresh
              </button>
            </div>

            {loadError ? (
              <div className="alert alert-error">
                Could not read the contract: {loadError}. Check RPC connectivity and refresh.
              </div>
            ) : null}

            {loading ? (
              <div className="empty-state">
                <span className="spinner" />
                <p className="muted">Loading disputes from BNB Testnet 97…</p>
              </div>
            ) : disputes.length === 0 ? (
              <div className="empty-state">
                <b>No disputes yet</b>
                <p className="muted small">
                  Open the first FHE dispute below and share it with your jury.
                </p>
              </div>
            ) : (
              <div className="dispute-list">
                {disputes.map((d) => (
                  <DisputeCard
                    key={d.id}
                    dispute={d}
                    chainNow={chainNow}
                    account={account}
                    adminAddress={adminAddress}
                    provider={provider}
                    signer={signer}
                    readContract={readContract}
                    onConnect={connect}
                    onRefresh={() => refresh(true)}
                    onNotify={notify}
                    anchorId={d.id === disputes[0]?.id ? "ai" : undefined}
                  />
                ))}
              </div>
            )}
          </section>

          <section id="create" className="section">
            <CreateDisputeForm
              account={account}
              adminAddress={adminAddress}
              walletReady={!!signer}
              busy={creating}
              onCreate={handleCreate}
              notify={notify}
            />
          </section>

          <section id="how" className="section how-section">
            <div className="section-head">
              <div>
                <span className="section-kicker">HOW IT WORKS</span>
                <h2>Primus FHE voting, step by step</h2>
              </div>
            </div>
            <div className="how-grid">
              <div className="how-card">
                <span className="how-icon">
                  <LockIcon size={19} />
                </span>
                <h4>Client-side FHE encrypt</h4>
                <p className="muted small">
                  Each juror encrypts their choice locally with{" "}
                  <span className="mono">@primuslabs/fhetransform-sdk</span>. Individual votes are
                  never exposed in plaintext on-chain.
                </p>
              </div>
              <div className="how-card">
                <span className="how-icon">
                  <SearchIcon size={19} />
                </span>
                <h4>Homomorphic tally</h4>
                <p className="muted small">
                  The contract compares and sums encrypted votes via{" "}
                  <span className="mono">FHEExecutor</span>, updating encrypted tally handles while
                  preserving juror privacy.
                </p>
              </div>
              <div className="how-card">
                <span className="how-icon">
                  <ScaleIcon size={19} />
                </span>
                <h4>KMS proof & outcome</h4>
                <p className="muted small">
                  After <span className="mono">closeVoting</span> unlocks the tally handles on Primus
                  ACL, <span className="mono">publicDecrypt</span> fetches a KMS signature verified
                  on-chain in <span className="mono">finalize</span>.
                </p>
              </div>
              <div className="how-card">
                <span className="how-icon">
                  <SparklesIcon size={19} />
                </span>
                <h4>AI briefing</h4>
                <p className="muted small">
                  The AI briefing explains any dispute in plain language from public on-chain data
                  only — never from encrypted ballots.
                </p>
              </div>
            </div>
            <p className="muted tiny footnote">
              Powered by Primus FHETransform on BNB Smart Chain Testnet (chain 97). Note: live
              encrypt/publicDecrypt requires Primus&apos;s testnet Jazz relayer to be funded.
            </p>
          </section>
        </main>

        <footer className="footer">
          <span>Synq Confidential Voting · Primus FHE</span>
          <span className="muted">·</span>
          <span className="muted">BNB Smart Chain Testnet 97</span>
          <span className="muted">·</span>
          <a href={explorerAddress(CONTRACT_ADDRESS)} target="_blank" rel="noreferrer">
            {shortAddr(CONTRACT_ADDRESS, 6)} ↗
          </a>
        </footer>
      </div>

      {toast ? (
        <div className={`toast toast-${toast.kind}`} role="status">
          <span className="toast-dot" />
          <span>{toast.message}</span>
        </div>
      ) : null}
    </div>
  );
}
