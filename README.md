# Synq — Confidential Dispute Voting + ACL (Standalone POC)

## What this is

When a client and a freelancer disagree over payment, someone has to decide: pay the freelancer, refund the client, or split the difference. If one person decides, people suspect favoritism. If everyone votes openly, later voters just follow the crowd.

This project is a small on-chain jury for that decision. A few jurors are named when the dispute is opened. Each juror first submits a hidden vote — a hash of their choice plus a secret salt — so nobody can see what they picked. After the deadline they reveal their choice and the salt. The contract checks each reveal against the original hash, counts the votes, and the choice with the most votes wins. A tie goes to Split. If not enough jurors turn up, the creator can cancel the dispute.

The website is the front door to it. Connect MetaMask on BNB Testnet, open a dispute, vote as a juror, reveal when the time comes, and finalize the result. An AI button (Groq) explains what's going on in plain Bangla or English.

**What it is not:** this isn't a full freelancing platform. There are no profiles, no escrow, and no money moves here — the contract only delivers the verdict, and the deal itself is just a hash. Votes stay hidden during commit but become public when revealed, so this is commit-reveal, not full FHE privacy. It's a testnet proof of concept, not audited.

**The vision:** dispute outcomes decided by rules anyone can check, not by whoever happens to be in charge.

> **Quick summary:** The **live, fully functional** build for presentations is now running on BNB
> Testnet 97: **commit-reveal sealed voting** (`ConfidentialVotingSealed`) + **Next.js UI**
> (Vercel-ready) + **Groq AI dispute briefing**. Jurors first submit only a commitment hash (the
> choice stays hidden), then reveal choice + salt after the deadline; the contract verifies and
> tallies them on-chain, picks the outcome by strict plurality (ties go to Split), and lets the
> creator cancel if quorum is not met. The live e2e run succeeded (dispute 0: RefundClient, tallies
> 1-2-0). Details in section 0A.
>
> Further down, the earlier Hardhat mock POC (FHE simulation — `MockFHEVM`, 16 tests) and the real
> Primus `@primuslabs/fhetransform-sdk` integration (`contracts/primus`) are documented; because
> Primus's testnet Jazz relayer is unfunded, real FHE `vote`/`publicDecrypt` is still blocked
> (section 0B).

---

## 0A. Presentation build — Sealed Voting (live, fully functional on BNB Testnet 97)

> **Note:** This is the build you can show live right now. It has no dependency on the Primus/Jazz
> relayer; it only needs BNB Testnet 97 + a wallet + (for the optional AI briefing) a Groq API key.

### Live deployment & proven e2e

| Item | Value |
|---|---|
| `ConfidentialVotingSealed` | `0x46d23ebEC1153B0905401e9a7e45B9be44301C0d` |
| Deploy tx | `0xe6b453b83767824ecbe74692b25f93b20abfab8de8c52def3c803e19360b3235` (block 149549976) |
| e2e dispute | dispute #0 (`deployments/bnb97.sealed.e2e.json`) |
| `createDispute` tx | `0x5a8c7c3b21de83a2ca2a3c128c5287a2dee4d33308dd66cb9b9e9a4c7a255bee` |
| 3 juror commits (hidden) | `0x85f0d054…0c71`, `0x15ce4aec…b471`, `0x8cc844a6…441c` |
| 3 juror reveals | `0x581701f9…e69b`, `0xff179efa…ee02`, `0x361bd1c7…1b8f` |
| `finalize` tx | `0x55a49be4c336952e8244bb966cfcb6f33bdfb37241a06da91bfeacce82de5d1` |
| Result | choices `[Release, Refund, Refund]` → tallies `1, 2, 0` → **RefundClient** ✅ |
| Deployment files | `deployments/bnb97.sealed.json`, `deployments/bnb97.sealed.e2e.json` (throwaway juror keys in gitignored `bnb97.sealed.jurors.local.json`) |

### What is implemented

| Piece | Path | What it does |
|---|---|---|
| Sealed voting contract | `contracts/ConfidentialVotingSealed.sol` | Two-phase commit-reveal: `createDispute` → `commitVote` (hash only) → `revealVote` (choice+salt verified) → `finalize` (strict plurality; ties → Split); `cancelDispute` if quorum not met after reveal deadline |
| Contract tests | `test/ConfidentialVotingSealed.test.ts` | 14 tests (commitments, phase windows, invalid reveals, all outcomes/ties, quorum/cancel) — total suite 30 passing with the earlier mock tests |
| Deploy / e2e scripts | `scripts/deploy-sealed-bnb97.mjs`, `scripts/e2e-sealed-bnb97.mjs` | Live deploy + full create → commit×3 → reveal×3 → finalize flow on chain 97 |
| Web app (Vercel-ready) | `web/` (Next.js 16 App Router, React 19, ethers v6) | Wallet connect, live dispute dashboard, create form, per-juror commit/reveal actions, countdowns, tally bars, outcome banner, BscScan links. UI/UX mirrors `https://synqaii.vercel.app/` (reference repo `hrk1415/synq`): monochrome near-black surfaces on the reference `bg1.webp` light-beam background, 68px icon rail that expands to 240px on hover/focus with pixel labels + mobile slide-in drawer, white primary buttons and connected wallet pill (balance, copy address, Disconnect), pixel `Press Start 2P` headings + `Inter` body (both self-hosted in `web/src/app/fonts`) |
| AI dispute briefing | `web/src/app/api/explain/route.ts` | Server-side Groq API call (`/api/explain`) with model fallback; receives only public on-chain fields; Bangla/English output |

### How the contract works

- Choices: `0 = Release to Freelancer`, `1 = Refund Client`, `2 = Split`.
- Outcomes: `0 = None`, `1 = Release to Freelancer`, `2 = Refund Client`, `3 = Split`.
- **Commit phase** (`now < commitDeadline`): whitelisted juror submits
  `keccak256(abi.encode(disputeId, juror, choice, salt))`. Only the hash is stored; the choice is not
  derivable from it. One commitment per juror.
- **Reveal phase** (`commitDeadline <= now <= revealDeadline`): juror submits `choice + salt`; contract
  recomputes the hash and accepts only an exact match. Tallies increment as votes are revealed.
- **Finalize** (anyone, after `revealDeadline`): requires `revealCount >= quorum`. Strict plurality wins;
  any tie (including a 3-way tie) falls back to **Split**.
- **Cancel** (creator, after `revealDeadline`): allowed only when quorum was not met.
- The browser stores each juror's `choice + salt` in `localStorage` keyed by dispute + juror address
  (same browser profile can hold all demo jurors' secrets while switching MetaMask accounts). Manual
  reveal inputs are available if the secret is missing.

### Presentation runbook (≈5 minutes)

1. **Add BNB Testnet to MetaMask** (or use an existing wallet): chain ID `97` (`0x61`), RPC
   `https://bsc-testnet-rpc.publicnode.com`, symbol `tBNB`, explorer `https://testnet.bscscan.com`.
2. **Demo accounts (testnet-only, throwaway keys — never use on mainnet):**
   - Admin / juror 1: the throwaway deployer key in `.env`
     (`0x72e4F828bf4b08Fac447568aA1E3166228cC2b78`).
   - Juror 2 & juror 3: two additional throwaway testnet wallets. If you ran
     `npm run e2e:sealed:bnb97` locally, the two generated keys are in the gitignored
     `deployments/bnb97.sealed.jurors.local.json` (addresses
     `0xCA9782d0D0aF139e6d9Bcf7331bc5430B4E03a4A`, `0x998C6c0Dd4F8bD5D64B46bfa21F853fBe72d39cd`);
     otherwise generate fresh testnet-only wallets and use their addresses.
   - Import them into MetaMask. **Top up with a little tBNB from a faucet before presenting**
     (current admin balance is only ~`0.00004 tBNB` after deploy + e2e; a fresh demo dispute costs
     ~`0.00003 tBNB` in gas plus ~`0.00002 tBNB` to fund each external juror; ~`0.01 tBNB` total is
     plenty for several runs).
3. **Open the app:** `npm run web:dev` locally (http://localhost:3000) or the Vercel URL.
4. **Create dispute:** connect account 1 → "Open a dispute" → paste the three juror addresses
   (or click "+ Add my connected wallet" for juror 1) → quorum `2` → preset **Demo · 90s / 60s** →
   "Create sealed dispute". Keep talking while the countdown runs.
5. **Commit (sealed):** as juror 1 pick an option and click "Seal … vote". Switch MetaMask to juror 2,
   refresh if needed, commit; repeat for juror 3. The jury list shows `Committed · sealed` — no choices
   are visible on-chain or in the UI.
6. **Reveal:** once the commit countdown hits zero, switch back through the three accounts and click
   **"Reveal my vote"** (the saved choice + salt are found in `localStorage`). Tallies update live.
7. **Finalize:** after the reveal countdown ends, click **"Finalize outcome"** (any account). The outcome
   banner and final tallies appear.
8. **AI briefing:** click **"Explain with AI"** (choose Bangla / English). Requires `GROQ_API_KEY`
   configured server-side.
9. **Already-finalized proof:** dispute #0 is live on-chain right now (RefundClient, tallies 1-2-0), so
   even before running the demo you can show a completed dispute + its AI explanation.

### Deploy the web app to Vercel

1. Push this repo to GitHub (already at `hrk1415/synq-confidential-voting`).
2. Vercel → **Add New Project** → import the repo → set **Root Directory** to `web`
   (Framework Preset: Next.js; build `npm run build` is auto-detected).
3. Add Environment Variables (Production + Preview):

   | Variable | Value |
   |---|---|
   | `NEXT_PUBLIC_CONTRACT_ADDRESS` | `0x46d23ebEC1153B0905401e9a7e45B9be44301C0d` |
   | `NEXT_PUBLIC_RPC_URL` | `https://bsc-testnet-rpc.publicnode.com` |
   | `NEXT_PUBLIC_CHAIN_ID` | `97` |
   | `GROQ_API_KEY` | your Groq API key (server-side only — **never** prefix with `NEXT_PUBLIC_`) |
   | `GROQ_MODEL` | optional, default `openai/gpt-oss-120b` (if unavailable the route tries `llama-3.3-70b-versatile`, `openai/gpt-oss-20b`, `llama-3.1-8b-instant`) |

4. Deploy; re-deploy after changing env vars. No private key is needed on Vercel — transactions are
   signed client-side in MetaMask. CLI alternative: `cd web && npx vercel --prod` (after `vercel login`).
5. Local check: first-time setup `npm --prefix web install`, then copy `web/.env.example` to
   `web/.env.local` (PowerShell: `Copy-Item web\.env.example web\.env.local`), fill
   `GROQ_API_KEY`, then `npm run web:build` and `npm run web:dev`.

### Scripts / tests

```bash
npx hardhat test                     # 30 passing (16 mock POC + 14 sealed)
npm run deploy:sealed:bnb97          # deploy ConfidentialVotingSealed to chain 97
npm run e2e:sealed:bnb97             # live create -> commit x3 -> reveal x3 -> finalize
npm run web:build                    # production build of the Next.js app
npm run web:dev                      # local dev server (http://localhost:3000)
```

### Honest scope note

This presentation build is **commit-reveal sealed voting**, not FHE: votes are hidden during the commit
phase (only hashes on-chain), and become public when revealed after the commit deadline; tallies are
computed from revealed votes on-chain. The real Primus FHE implementation (`contracts/primus/*`) is
preserved and tested against a live 97 fork (section 0B) but its hosted Jazz relayer is currently
unfunded/failing, so real `encrypt`/`publicDecrypt` cannot complete on 97 right now.

---

## 0B. Real Primus FHE integration on BNB Testnet 97 — future-ready, currently blocked

> **Note:** `ConfidentialVotingPrimus` is **deployed live on BNB Testnet 97**
> (`0x7139b86490ff9288417BBbc3eeE451E25b742445`, tx `0xda2892aa…33cf`, block `149547968`) using the
> real Primus SDK (`@primuslabs/fhetransform-sdk@0.4.7`) and the real on-chain system contracts on 97
> (FHEExecutor / ACL / Decryption). After the deployer `0x72e4…2b78` was funded with 0.0005 tBNB, the
> deploy, live `createDispute` (dispute 0) and live `closeVoting` all succeeded against the real 97
> contracts (txs below). **However, the real end-to-end flow (`vote` → `publicDecrypt` → `finalize`)
> has not completed yet**, because of two external blockers: (1) Primus's testnet Jazz relayer
> (gateway) is still unfunded — both the `encrypt` and `publicDecrypt` endpoints return the same
> error: `insufficient funds for gas * price + value: balance 3050352595965`, so Jazz cannot produce
> an inputProof or a decryption proof; (2) after deployment the deployer wallet holds only
> `0.000245 tBNB` — funding 3 jurors plus vote fees needs roughly `0.004 tBNB` more. Nice-to-know:
> the newer `@primuslabs/fhe-contracts` package is not published on npm, so `nc97-fhe-contracts@0.1.0`
> is used via an npm alias and `PrimusConfig97.sol` was written to match the real ABI deployed on 97.

### What is implemented (real, not mock)

| File | Purpose |
|---|---|
| `contracts/primus/PrimusConfig97.sol` | chain-97-only wiring to the real Primus contracts (`ACL 0x73d8…98B5`, `FHEExecutor 0xfA1f…1ceb`, `Decryption 0x979A…b4d7`), `chargeFee`, `_makePubliclyDecryptable` (ACL `allowForDecryption`), `_checkDecryptionProof` (Decryption `verifyPublicDecryptionEIP712KMSSignature`) |
| `contracts/primus/ConfidentialVotingPrimus.sol` | Same dispute logic as the mock POC, compiled against the real `FHE` library: `fromUnverified`, `eq` (scalar), `select`, `add`, `accessPolicy`, public-decryptable tallies, sync KMS proof check in `finalize` |
| `scripts/deploy-bnb97.mjs` | Deploys to chain 97 using `PRIVATE_KEY`/`RPC_URL` from `.env`, writes `deployments/bnb97.json` |
| `scripts/e2e-bnb97.mjs` | Real flow: `createDispute` → SDK `encrypt` ×3 → `vote` ×3 → `closeVoting` → SDK `publicDecrypt` → `finalize`, writes `deployments/bnb97.e2e.json` |
| `scripts/fork-smoke-bnb97.ts` + `hardhat.fork97.config.ts` | Local Hardhat chain forked from **live 97 state**, talks to the real deployed Primus system contracts (no mocks) |

### Verified on a fork of live 97 state (`npm run smoke:fork97`)

Run against block `149533963` with the real deployed FHEExecutor / ACL / Decryption:

- `createDispute` with `msg.value = 0` → reverts with `ZeroAmount()` (`0x1f2a2005`) from the real
  FHEExecutor `chargeFee`. With `msg.value = 0.0001 tBNB` → succeeds (gas `382283`).
- Two real `trivialEncrypt` calls produce equal encrypted-zero handles
  (`0x893cf3ef…100321`); `ACL.isAllowed(handle, voting) == true`,
  `ACL.isAllowedForDecryption(handle) == false`.
- `vote` by a non-juror with `0.000936 tBNB` attached → `NotJuror()` (proves the real
  `chargeFee(msg.sender)` call executes and the guard fires afterwards).
- `closeVoting` → real `ACL.isAllowedForDecryption(handle) == true` for all three tally handles.
- `finalize` with a forged proof → reverts with `DeserializingDecryptionProofFail()`
  (`0x8d9c3069`) from the real Decryption contract.

### Live on BNB Testnet 97 (2026-12-20)

Deployment (`deployments/bnb97.json`, public txs):

| Item | Value |
|---|---|
| `ConfidentialVotingPrimus` | `0x7139b86490ff9288417BBbc3eeE451E25b742445` |
| Admin / deployer | `0x72e4F828bf4b08Fac447568aA1E3166228cC2b78` |
| Deploy tx | `0xda2892aa6ec3c001859138b26582ba71c7e80f61ab5197e80c85fa70f84733cf` (block 149547968, gas 1,957,857) |
| Live `createDispute` tx | `0x22e3b73b322ba939726d500cf42f202eab486e31fee85a6d87732be30b0cbaf8` (block 149548068, disputeId 0, gas 405,976) |
| Live `closeVoting` tx | `0xa9033444150cbf1f45ad809ea0f93254ccf3a6e38a8611b932170bccc4c00629` (gas 82,719) |
| Tally handles (all equal encrypted 0) | `0x893cf3ef4f53832c180fb7d26c98c48fd5b5d1fa0000000008e9ec2408100321` ×3 |

Live checks (real 97 system contracts, raw log in `deployments/bnb97.live-check.json`):

- `voting.admin()`, `ACL_ADDRESS()`, `FHE_EXECUTOR_ADDRESS()`, `DECRYPTION_ADDRESS()` return the
  expected real 97 addresses.
- After `createDispute`: the two `trivialEncrypt` tallies produced equal handles;
  `ACL.isAllowed(handle, voting) == true`; `ACL.isAllowedForDecryption(handle) == false`
  before close.
- After `closeVoting`: `ACL.isAllowedForDecryption(handle) == true` for all three tallies.

This dispute 0 was created and closed without votes (only a live plumbing/ACL check on the
real contracts; it has zero tallies). No real voter `inputProof`/`decryptionProof` could be
obtained yet because of the Jazz relayer issue below.

### Real SDK check (hosted Jazz testnet) — STILL BLOCKED

`@primuslabs/fhetransform-sdk@0.4.7` is installed and its Node/WASM path works up to the
hosted Jazz call: key URL fetch, TFHE ZK encryption locally, then `POST /v2/input-proof`
(202, job queued). The job then fails while Primus' own relayer tries to send the on-chain
proof-registration transaction. Both SDK endpoints fail the same way against the live 97
relayer balance (`3050352595965` wei):

```
[06:58 UTC] input-proof:  Transaction failed ... error code -32000:
            insufficient funds for gas * price + value: balance 3050352595965,
            tx cost 13082200000000, overshot 10031847404035
[07:08 UTC] input-proof:  Transaction failed ... error code -32000:
            transaction gas price below minimum: gas tip cap 1, minimum needed 100000000
[08:51 UTC] input-proof:  Transaction failed ... error code -32000:
            insufficient funds for gas * price + value: balance 3050352595965,
            tx cost 13082200000000, overshot 10031847404035
[08:52 UTC] public-decrypt: Transaction failed ... error code -32000:
            insufficient funds for gas * price + value: balance 3050352595965,
            tx cost 24540450000000, overshot 21490097404035
```

So `encrypt` cannot currently return handles/inputProof, and `publicDecrypt` cannot return
cleartexts/decryptionProof on 97 — this is a Primus testnet infrastructure issue (relayer tx
failing on-chain; no `VerifyProofRequest` logs on `0x2612…C4dec` in the last ~120k blocks, no
ACL/Decryption logs in the last 60k blocks at the time of testing). Mainnet Jazz rejects chain
97 (`Must match Gateway chain ID 56; received 97`), so there is no alternative endpoint.

### Blocker & how to finish

1. **Primus Jazz testnet relayer must be funded / fixed** (contact Primus; its relayer tx
   fails with insufficient funds on chain 97). Without it no real `encrypt`/`publicDecrypt`
   proof on 97.
2. **Fund the deployer** `0x72e4F828bf4b08Fac447568aA1E3166228cC2b78` (throwaway testnet-only
   key in `.env`) with ~`0.004 tBNB` more for the full e2e run (3 jurors × 0.0012 tBNB
   funding + ~0.00001 createDispute + gas buffer; a vote costs ≈ 0.000459 tBNB of FHE fees,
   SDK's conservative estimate is 0.000936 tBNB). Current balance: ~0.00004 tBNB
   (after the presentation sealed-contract deploy + e2e in section 0A).
3. Then run:
   ```bash
   npm run e2e:bnb97       # real encrypt -> vote x3 -> close -> publicDecrypt -> finalize
   ```
   (`npm run deploy:bnb97` is already done; only needed again for a fresh deployment.)

### On-chain fee notes (BNB Testnet 97, read live from FHEExecutor)

- `getAllOpPrices()`: `fheAdd` 108000 gwei, `fheEq` 9000 gwei, `fheIfThenElse` 36000 gwei,
  `trivialEncrypt` 0, `verifyAttestation` 0 (indices 1, 9, 15, 16, 17).
- `vote` runs `verifyAttestation` + 3×`fheEq` + 3×`fheIfThenElse` + 3×`fheAdd` ≈
  `4.59e14 wei` = **0.000459 tBNB**. `sdk.estimateFheFee(addr, "vote", 97n)` returns a
  conservative `0.000936 tBNB`; overfunding stays as prepaid balance on the FHEExecutor.
- `createDispute` only runs 2×`trivialEncrypt` (price 0), but `chargeFee` reverts on
  `msg.value == 0` (live check reverted with `ZeroAmount()`), so attach a tiny nonzero value
  (scripts use 0.00001–0.0001 tBNB).
- `closeVoting` and `finalize` do no fee-bearing FHE ops, so they are plain (non-payable).

---

## 1. What the mock FHE POC shows (earlier Hardhat demo)

> These sections document the original in-process mock FHE prototype kept for reference.
> The presentation build is section 0A; the real Primus integration is section 0B.

- A Synq-style dispute (`dealId`, whitelisted jurors, deadline, quorum) with three outcomes:
  - `0` = **ReleaseToFreelancer**
  - `1` = **RefundClient**
  - `2` = **Split** (also the fallback when there is no strict plurality)
- **Jurors' votes are encrypted.** Eligibility (`isJuror`), one-vote-per-juror (`hasVoted`),
  and the time window are enforced in plaintext; the *choice* is never decrypted on-chain.
- **Homomorphic tallying** without any branch on encrypted data:
  ```solidity
  ve_uint32 choice = FHE.fromUnverified(encryptedChoice);
  ve_uint32 incRelease = FHE.select(FHE.eq(choice, 0), FHE.asVEUint32(1), FHE.asVEUint32(0));
  ...
  ve_uint32 releaseTally = FHE.add(ve_uint32.wrap(d.tallyHandles[0]), incRelease);
  FHE.accessPolicy(releaseTally, address(this)); // new handle => re-apply ACL
  ```
- **ACL**:
  - Every FHE op returns a **new** handle; permissions never carry over to new handles.
  - The voting contract gets `Persistent` ("use") access to its tally handles, and **no**
    decrypt right (`Persistent`/`Transient` ≠ `Decryptable`).
  - Jurors and outsiders get **no** `Persistent`, `Decryptable`, or public access while voting
    is open; `userDecrypt` and `publicDecrypt` both refuse.
  - Only the handle owner (the voting contract) can call `accessPolicy` /
    `makePubliclyDecryptable`; a juror cannot grant themselves access.
- **Closing & reveal:** after the deadline anyone (or the admin early) calls `closeVoting`,
  which marks the three current tally handles publicly decryptable. Only aggregate tallies
  become readable; there is no per-juror ballot stored anywhere.
- **Synchronous on-chain finalization:** the client submits `cleartexts` + `decryptionProof`
  from the KMS-style public decryption; `finalize` calls `FHE.checkSignatures(handles,
  cleartexts, proof)` **before** trusting any number, checks quorum on valid votes, computes
  the outcome deterministically, and uses `status == Finalized` as replay protection.
- **Malformed choices are abstentions:** an encrypted value like `7` matches none of the three
  options, increments no tally, and earns no quorum credit (quorum is checked against the
  decrypted sum of tallies).

## 2. Honest security note — this mock is NOT secure FHE

`contracts/mocks/MockFHEVM.sol` is a local stand-in for Primus' ACL + FHEExecutor + KMS. It is
offline and deterministic so the whole flow runs on plain Hardhat, but:

| Concern | Real Primus FHETransform | This POC (mock) |
|---|---|---|
| Encryption | TFHE via Wasm SDK + KMS attestation | XOR keystream from a **public** test key + nonce |
| Calldata privacy | real ciphertext | ciphertext hides the choice, but the key is on-chain |
| Computation | off-chain AlphaTrion coprocessor, async handles | synchronous in-contract plaintext math |
| Storage | FHE ciphertexts / handles | handles + plaintext in a `private` mapping (node can read) |
| ACL | on-chain ACL contract | modelled per-handle: owner, `Persistent` / `Transient` / `Decryptable`, public flag |
| Transient grants | expire at end of tx (transient storage) | **do not expire** (not relied on by the app) |
| Decryption proof | threshold KMS signature + SpaceBridge | single ECDSA signer (`decryptionSigner`) |

What **is** faithfully modelled: opaque `bytes32` handles, new handle per operation, ACL
ownership and non-inheritance, "use" vs "decrypt" rights, sender-bound single-use encrypted
inputs, public-decryptable handles, cleartext+proof submission, and synchronous proof
verification on-chain.

Everything that is application logic — the voting contract, ACL usage pattern, input binding
check, replay protection, quorum and tie rules — is written to mirror the real Primus API.

## 3. Quick start

Requires Node.js 20+.

```bash
npm install
npx hardhat compile
npx hardhat test     # 30 passing (16 mock FHE + 14 sealed commit-reveal)
npm run demo         # full mock FHE walkthrough on the in-process Hardhat network
npm run web:dev      # Next.js presentation UI (after installing web/ deps)
```

`npm run demo` deploys the mock system + `ConfidentialVoting`, opens a 5-juror dispute
(quorum 3), casts encrypted votes `[0, 0, 1, 2]` (+ 1 abstention), shows ACL rejecting
decryption before close, closes voting, builds the KMS-style public decryption
(`tallies = [2, 1, 1]`), rejects tampered cleartexts, finalizes as
`ReleaseToFreelancer`, and rejects a replay.

## 4. End-to-end flow

```
Juror wallet                         ConfidentialVoting                     MockFHEVM (ACL + Executor + KMS)
    |  encrypt(choice) -> uve_uint32 {handle, dataType, data}
    |------------------------------------ vote(disputeId, encryptedChoice) --------->|
    |                                        |  plaintext checks: isJuror, !hasVoted,   |
    |                                        |  before deadline                         |
    |                                        |-- FHE.fromUnverified ------------------>| verify sender-bound input, consume once,
    |                                        |                                         | create handle owned by contract
    |                                        |-- FHE.eq(choice, 0/1/2) --------------->| new bool handles
    |                                        |-- FHE.select(eq, 1, 0) ---------------->| new uint32 handles (one-hot)
    |                                        |-- FHE.add(tally, inc) ----------------->| new tally handles
    |                                        |-- FHE.accessPolicy(newTally, this) ---->| Persistent use right
    |                                        |  store new handles in Dispute           |
    |                                                                                  |
anyone/keeper
    |-- after deadline (or admin early): closeVoting(disputeId) --------------------->|
    |                                        |-- FHE.makePubliclyDecryptable(tally_i)->| public decrypt flag
    |                                        |                                         |
    |  publicDecrypt(tallyHandles) -> cleartexts + decryptionProof (off-chain, KMS)
    |-- finalize(disputeId, cleartexts, decryptionProof) ----------------------------->|
    |                                        |-- FHE.checkSignatures(handles,          | verify threshold/ECDSA
    |                                        |     cleartexts, proof) ---------------->| signature over exact data
    |                                        |-- checks validVotes <= voteCount        |
    |                                        |-- checks validVotes >= quorum           |
    |                                        |-- outcome = strict plurality or Split   |
    |                                        |-- status = Finalized (replay guard)     |
```

### Ordering rule

`closeVoting` marks the **current** tally handles public. Because every vote produces new
handles, no vote is allowed after close (`AlreadyClosed`), so the public handles can never
become stale. If you later add a "cancel / re-open" feature, make sure it creates new handles
and re-applies ACL policies instead of reviving old ones.

### Quorum & tie rules (change per product needs)

- Quorum is met when `releaseVotes + refundVotes + splitVotes >= quorum` — i.e. only
  well-formed votes count. Cast votes (`voteCount`) includes malformed ones and is public.
- Strict plurality wins: `release > refund && release > split` → freelancer; symmetric for
  refund; everything else (2-way tie, 3-way tie) → **Split** fallback.
- Admin may close early (e.g. once all jurors voted); anyone may close once `block.timestamp >=
  deadline`. Finalization is permissionless: the signed tallies are the authority.

## 5. Project layout

```
synq-confidential-voting/
├── contracts/
│   ├── ConfidentialVotingSealed.sol   # presentation sealed commit-reveal voting (live on 97)
│   ├── ConfidentialVoting.sol         # earlier mock FHE POC app logic
│   ├── fhe/                           # mock-side Primus-style library facade
│   ├── mocks/
│   │   └── MockFHEVM.sol              # local mock: ACL + ops + ECDSA "KMS" proof verifier
│   └── primus/
│       ├── PrimusConfig97.sol         # real BNB Testnet 97 wiring (ACL/Executor/Decryption, fees)
│       └── ConfidentialVotingPrimus.sol # real-FHE-library voting contract (blocked on relayer)
├── test/
│   ├── ConfidentialVotingSealed.test.ts # 14 sealed-voting tests
│   ├── ConfidentialVoting.test.ts     # 16 mock FHE tests
│   └── helpers.ts
├── scripts/
│   ├── deploy-sealed-bnb97.mjs        # deploy ConfidentialVotingSealed to chain 97
│   ├── e2e-sealed-bnb97.mjs           # live sealed commit -> reveal -> finalize flow
│   ├── deploy-bnb97.mjs               # real Primus 97 deployment
│   ├── e2e-bnb97.mjs                  # real Primus SDK flow (blocked by Jazz relayer)
│   ├── fork-smoke-bnb97.ts            # real Primus contracts on a local 97 fork
│   └── demo.ts                        # runnable mock FHE walkthrough
├── deployments/
│   ├── bnb97.sealed.json              # sealed contract deployment (public)
│   ├── bnb97.sealed.e2e.json          # proven live dispute #0 result + tx hashes
│   ├── bnb97.json / bnb97.live-check.json / bnb97.e2e.json # Primus records
│   └── *.local.json                   # throwaway testnet keys (gitignored, never commit)
├── web/                               # Next.js 16 presentation UI (Vercel root = web)
│   ├── src/app/                       # layout, page, global CSS, icon, /api/explain route
│   ├── src/components/                # VotingApp, DisputeCard, CreateDisputeForm, AiExplainer
│   ├── src/lib/                       # ABI, contract helpers, formatting, localStorage keys
│   ├── src/types/global.d.ts          # window.ethereum typing
│   ├── .env.example                   # public config + server-only GROQ_API_KEY placeholder
│   ├── next.config.ts / tsconfig.json / package.json / package-lock.json
├── primus/
│   └── ConfidentialVoting.primus.sol  # UNCOMPILED reference draft (new docs API)
├── hardhat.config.ts                  # local (31337) + BNB Testnet 97 network
├── hardhat.fork97.config.ts           # fork of live 97 state for smoke tests
├── package.json
└── tsconfig.json
```

## 6. Mapping to real Primus FHETransform

| POC (mock) | Real Primus FHETransform | Notes |
|---|---|---|
| `FHE.fromUnverified(uve_uint32)` | `FHE.fromUnverified(uve_uint32)` | same name/shape; real call verifies KMS attestation |
| `FHE.asVEUint32`, `FHE.eq`, `FHE.select`, `FHE.add`, `FHE.toBytes32` | same | real handles are resolved asynchronously by AlphaTrion |
| `FHE.accessPolicy(value, account[, PermissionType])` | same (also `ve_bool` overloads) | Persistent is default; `Decryptable` only grants decryption |
| `FHE.makePubliclyDecryptable(value)` | same | calls ACL `allowForDecryption` |
| `MockFHEVM.userDecrypt(handle)` | `sdk.userDecrypt({ payloads: { handle, contractAddress } })` | Decryptable grant or public required |
| `publicCleartexts(handles)` + `kmsSigner.signMessage(digest)` | `sdk.publicDecrypt(...)` returning `cleartexts` + `decryptionProof` | KMS threshold signature; no signer needed on client |
| `FHE.checkSignatures(handles, cleartexts, proof)` | `FHE.checkSignatures(bytes32[] handlesList, bytes cleartexts, bytes decryptionProof)` | synchronous; reverts on forged/mismatched data |
| `MockPrimusConfig(address fhevm)` | `PrimusConfig` (no args) | auto-selects ACL/Executor by `block.chainid` |
| no fees | `payable` + `chargeFee` / `chargeFeeWith` | FHE ops are paid in native token |
| sync mock ops | async off-chain compute | wait for computation to settle before decrypting |
| old async callbacks | disabled (`requestDecryption*` are stubs) | do **not** build on callbacks |

### Moving this POC to real Primus (BNB Testnet 97)

> Status: steps 1–4 are implemented in `contracts/primus/*`, `scripts/deploy-bnb97.mjs` and
> `scripts/e2e-bnb97.mjs` (see section 0B). Step 6-7 remain blocked on the external items in
> section 0B.

1. **Get access to current packages.** The docs' package `@primuslabs/fhe-contracts` is not
   on public npm right now (`npm view` → 404); the starter template's alias
   `nc97-fhe-contracts@0.1.0` has the older API (`requestDecryption` callback style and a
   stub `_verifySignatures` that returns `true`). `ConfidentialVotingPrimus` deliberately does
   **not** use those legacy decryption helpers: it calls the live 97 contracts directly for
   `allowForDecryption` and `verifyPublicDecryptionEIP712KMSSignature` via `PrimusConfig97`.
   The FHE ops it uses (`fheAdd`, `fheEq`, `fheIfThenElse`, `trivialEncrypt`,
   `verifyAttestation`, `chargeFee`) were confirmed present in the deployed 97 FHEExecutor
   implementation bytecode and exercised on a 97 fork.
2. **Pick a supported network.** Hosted SDK encryption/decryption is supported on BNB Mainnet
   (56), BNB Testnet (97), and local (31337). Sepolia (11155111) is contract-only for
   FHETransform, so the full flow cannot be demoed there.
3. **Swap the FHE layer.** Replace `contracts/fhe/*` + `contracts/mocks/*` imports with the
   real package, inherit `PrimusConfig`, and start from `primus/ConfidentialVoting.primus.sol`.
4. **Add fees.** Mark functions that perform FHE work (`createDispute` because of the
   encrypted-zero init, and `vote`) as `payable` with `chargeFee`. Confirm the exact fee
   handling for `closeVoting` / decryption in the current FHE Fees docs.
5. **Replace the client helpers.**
   - `encryptVoteInput(...)` → real SDK encryptor producing `{ handle, dataType, data }`.
   - `publicDecryptTallies(...)` → real SDK `publicDecrypt` for the 3 handles, returning
     `cleartexts` + `decryptionProof`.
   - Check the exact `cleartexts` layout returned for 3 handles. `finalize` assumes
     `abi.encode(uint32 release, uint32 refund, uint32 split)` (96 bytes); adjust
     `TALLY_BYTES_LENGTH` and the `abi.decode` types if the SDK returns another layout.
   - On `vote`, send enough native token for `chargeFee`; handle fee estimation/refunds.
6. **Handle async computation.** In Primus, result handles return immediately but real
   ciphertext fills in after off-chain coprocessor work. After the last vote tx, wait until
   the computation is settled before `closeVoting`/decryption (use the SDK status query /
   events per current docs).
7. **Test on BNB Testnet 97** with a small jury before touching Synq's Sepolia deployment.

## 7. How this plugs into Synq

- **Where it fits:** Synq's dispute lifecycle (`Resolution Proposed` → `Final Review` →
  `ResolutionExecuted`, with primary/emergency resolver committees). `createDispute` maps a
  Synq deal id (e.g. the `NexotiqDeal` id or a `keccak256` of it) to a confidential vote.
- **Jurors:** the whitelist can be the 2-of-3 resolver committee today or a larger jury /
  community pool tomorrow (quorum and deadline are parameters).
- **Escrow settlement:** after `finalize`, a Synq settlement function (or keeper) reads
  `getOutcome(disputeId)` / `getFinalTallies(disputeId)` and executes the existing
  release/refund/split path. You can restrict `finalize` to a Synq resolver executor role,
  or leave it permissionless as here — the KMS proof already authenticates the numbers.
- **Front-end:** jurors call the SDK encrypt → `vote`; anyone can fetch the three handles
  after close and call `publicDecrypt`; the returned cleartexts + proof go straight to
  `finalize`.

### Privacy caveats (say these out loud)

- **Who voted and when is public**, as is `voteCount` and the existence of a vote.
- **A 3-member committee leaks individual votes from the tally.** E.g. tallies `[2, 1, 0]`
  with three voters tells you exactly who voted for what. Ballot privacy is only meaningful
  with a larger jury / community pool (or if only the aggregate outcome matters).
- **Encrypted votes still cost fees** and depend on async off-chain compute in production.
- **Malformed choices** (anything except 0/1/2) are silently treated as abstentions and do
  not count toward quorum. This is safe (no tally corruption) but means a juror can waste
  their ballot; add client-side validation too.
- **zkFHE / vFHE (HasteBoots)** is not part of this POC: it is research-stage and not in the
  FHETransform SDK. The on-chain guarantees here come from deterministic Solidity rules,
  ACLs and verified decryption proofs.

## 8. Test coverage (30 passing)

- **Sealed presentation contract (14 tests, `test/ConfidentialVotingSealed.test.ts`):**
  creation validation (jurors, duplicates, quorum, deadlines); sealed commitment accepted only
  during commit phase and hides the choice; non-juror / zero / duplicate / late commits rejected;
  reveals rejected before commit deadline, after reveal deadline, with bad salt/choice, or without
  commitment; strict-plurality outcomes and every tie → Split; quorum enforcement and
  creator-only cancel; on-chain `computeCommitment` matches the off-chain hash.
- **Mock FHE POC (16 tests, `test/ConfidentialVoting.test.ts`):**
  encrypted zero tallies with use-but-not-decrypt rights; encrypted vote calldata; ACL
  non-inheritance and no self-grant; sender binding / tamper rejection / single-use input;
  malformed choices as abstentions; public-decryptable tallies only after close; strict plurality
  outcomes and tie → Split; forged/tampered/reused proofs rejected; replay protection and quorum.

## 9. Known limitations / next steps

**Sealed presentation build (section 0A):**

- **Presentation POC, not audited.** No mainnet funds, no real value settlement in this contract.
  Use throwaway testnet-only keys and never commit `.env` or `*.local.json`.
- **Not FHE.** During commit, choices are hidden by hash commitments; at reveal, each juror's
  choice + salt are published on-chain, so individual choices become public. Only the aggregate
  tallies drive the outcome. Real FHE voting is the parked path in `contracts/primus/*` (0B).
- **Juror secret is browser-local.** Choice + salt are saved in this browser's `localStorage`.
  Clearing storage or switching devices requires entering them manually (they must be backed up
  before reveal). Anyone with access to that browser profile can read them.
- **Creator-only cancel, no re-open.** If quorum is missed after `revealDeadline`, only the
  dispute creator can cancel; there is no timeout auto-cancel or dispute reopening.
- **Selective abstention is possible.** A juror can commit and then skip revealing (for example
  after seeing earlier reveals), which can lower the tally or push the dispute below quorum.
  There is no staking, slashing, or forced-reveal incentive in this POC, and anyone can open a
  dispute with any jury. Production use needs juror selection, staking/rewards, and settlement
  integration.
- **UI shows the latest 12 disputes** (newest first) and polls the public RPC every 7 seconds.
  Earlier disputes remain readable via BscScan or direct contract calls.
- **AI briefing needs `GROQ_API_KEY`** in Vercel / `web/.env.local`. The route sends only
  whitelisted public on-chain fields, never choice/salt, and applies a best-effort per-IP rate
  limit. Output can still be wrong; treat it as an explanatory aid, not an oracle.
- **Public RPC dependency.** The app reads from `https://bsc-testnet-rpc.publicnode.com` by default;
  override `NEXT_PUBLIC_RPC_URL` if it is unavailable.

**Original mock FHE POC (sections 1-4):**

- This mock backend must be replaced with the real Primus packages + a BNB Testnet 97 (or
  local Primus stack) deployment before any security claim.
- `Transient` permissions in the mock do not auto-expire at transaction end (the app never
  relies on cross-transaction transient grants; production Primus uses transient storage).
- The reference `primus/ConfidentialVoting.primus.sol` is intentionally not compiled here —
  it targets the new package that is not publicly installable yet. Double-check `chargeFee`,
  `PrimusConfig`, and the multi-handle `cleartexts` layout against the version Primus gives
  you.
- Possible product extensions for the mock FHE contract (not implemented there; the sealed
  presentation build already covers dispute cancellation): encrypted delegation / abstain option,
  juror replacement, settlement callback restricted to a Synq executor, and the Confidential
  Reputation / zkFHE roadmap items.
