# Agent Private Pay Console

An AI agent that pays for API calls privately — payment amounts and
counterparties hidden by **AnomaPay**, network metadata hidden by the
**Nym mixnet** — with hard spending controls so the agent can never overspend.

Built for the [BNB Chain Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon)
(AnomaPay track + Nym track).

**Live demo:** https://ronaldo199054-coder.github.io/private-agent-pay/
(deployed automatically to GitHub Pages on every push to `main` via
`.github/workflows/pages.yml`; first load is heavy — the mixnet and AnomaPay
WASM bundles inline to ~6.5 MB gzipped)

## The problem

Pay-per-call APIs are the natural business model for AI agents, but paying
on-chain today leaks everything: how much the agent pays, whom it pays, how
often, and from which IP address it calls. A competitor watching the chain
and the network can reconstruct the agent's entire strategy and supplier list.

This console closes both leaks at once:

- **AnomaPay** (shielded transfers on BNB Chain) hides the amount and the
  sender/receiver link of each payment.
- **Nym mixnet** hides the agent's IP address and request timing from RPC
  providers and API servers.
- **Spending policy** bounds what the agent may pay at all: per-transaction
  limit, rolling-24h limit, per-recipient 24h cap, a fail-closed recipient
  whitelist (empty blocks everyone unless allow-any is explicitly on), and
  human approval at or above a threshold (below it, payments auto-approve).
  Budget is **reserved before signing** in the same step as the policy check,
  so concurrent requests cannot race past a cap.

## How it works

1. **Agent identity.** The agent holds an AnomaPay four-key keyring
   (authority / nullifier / encryption / discovery). Its Pay Address is what
   API providers get paid to. Keyring generation runs locally with
   `@anomaorg/anoma-app-sdk`.
2. **Spending policy check + reservation.** Every payment request the agent
   makes is evaluated against the policy and, unless rejected, its amount is
   reserved against every cap in the same synchronous step — before signing
   and before any human-approval wait. Reservations settle on success,
   release on failure/denial, and expire after 10 minutes if abandoned.
   Rejected requests never reach signing.
3. **Private payment (AnomaPay).** Mint (shield) USDT from the agent's EVM
   wallet into a private resource via Permit2 + forwarder contract, transfer
   shielded → shielded to the provider's Pay Address, provider burns
   (unshields) to its own wallet. Amount and counterparty are not visible
   on-chain during the transfer.
4. **Private network path (Nym).** All JSON-RPC and API traffic goes through
   `@nymproject/mix-fetch`. viem's HTTP transport is given `mixFetch` as its
   `fetchFn`, so even the RPC provider only sees the mixnet exit gateway.
   The console's routing report shows direct vs mixnet exit IP and per-request
   latency, so routing can be verified rather than trusted.

## Privacy model — what is hidden, what is not

| Observer | What they see | What they cannot see |
|---|---|---|
| Public chain watcher | Shield (mint) and unshield (burn) boundary addresses and amounts | Transfer amount, sender/receiver link inside the shielded pool |
| RPC provider / API server | Requests arriving from a Nym exit gateway IP | The agent's real IP, request origin, timing correlation |
| AnomaPay backend (Heliax) | Proving requests it processes | — trust boundary, see below |

Honest limits:

- Shield/unshield boundaries are public, as with any shielded pool. Amount
  correlation at the boundaries is a known residual risk.
- The AnomaPay proving backend is a trust boundary for payment privacy until
  proving is fully client-side.
- The mixnet adds latency (tunnel setup ~30s once, then sub-second to a few
  seconds per request). Fine for agent API payments, not for HFT.

## Run it

Requirements: Node.js ≥ 22.

```bash
npm install
npm run dev        # http://localhost:5173
```

Headless end-to-end verification (mixnet tunnel, exit-IP comparison, BSC
testnet RPC through viem + mixFetch, keyring generation, policy decisions):

```bash
npm run verify:nym
```

In the UI: connect the mixnet tunnel (first time ~30s), compare exit IPs,
query BSC testnet block/balance through the mixnet, set a spending policy,
generate the agent keyring, and simulate an agent payment request.

## Current status (honest)

| Part | Status |
|---|---|
| Nym mixnet tunnel + exit-IP proof | ✅ working, verified live |
| BSC testnet RPC via mixnet (viem `fetchFn`) | ✅ working, verified live |
| Routing report (route, latency, result per request) | ✅ working |
| Spending policy engine + approval flow (fail-closed whitelist, reserve-before-signing, rolling 24h, approval threshold, per-recipient cap; `npm run test:policy`, 17 tests) | ✅ working |
| AnomaPay keyring / Pay Address generation (local SDK) | ✅ working |
| AnomaPay shielded transfer execution | ⏳ blocked on Heliax backend credentials |

The AnomaPay docs state that backend/indexer/Envio access requires contacting
Heliax for credentials; that request is in flight. AnomaPay is deployed on
BSC mainnet (no BSC testnet deployment), so the first real transfer will be a
small mainnet payment. Until credentials arrive, the console deliberately
shows **"approved by policy — but not executed"** instead of simulating a
transfer. Configuration slots are ready in `.env.example`
(`VITE_ANOMAPAY_BACKEND_URL`, `VITE_ANOMAPAY_INDEXER_URL`,
`VITE_ANOMAPAY_ENVIO_URL`); fill them in `.env.local` once issued.

## Stack

- TypeScript + Vite (vanilla, no framework)
- `@nymproject/mix-fetch` 3.1.2 — mixnet fetch, no credentials needed
- `viem` — BSC JSON-RPC with mixFetch injected as transport `fetchFn`
- `@anomaorg/anoma-app-sdk` 2.0.1 — keyring, Pay Address, transfer primitives
  (Vite config excludes `@anomaorg/arm-bindings` from pre-bundling, per SDK README)

## Roadmap

1. Wire AnomaPay transfer execution once Heliax credentials land; settle a
   first real pay-per-call payment on BSC mainnet.
2. Pay-per-call API gateway demo: provider verifies shielded payment, then
   serves the API response over the mixnet.
3. Passkey-derived agent keyring (SDK supports WebAuthn PRF) instead of
   in-tab demo identity.

## Approval semantics (decision, stated)

When a human approves, the approval is **consumed** inside the ledger lock
against a freshly read ledger, bound to that reservation id, recipient and
amount, with a 10-minute expiry. It is single-use: replay after spend and
consume after expiry both fail.

If the transfer then fails or stalls (e.g. missing Heliax credentials), the
**budget reservation is released** so no money counts against the limits, but
the **human approval does not come back**. A retry needs a fresh request and,
at/above the threshold, a fresh approval. Consuming is the safe default: a
failed transfer must never become a reusable approval.

## Where the boundary belongs: ERC-4337 session keys (design, not built)

The browser policy layer above is a suggestion against incognito windows,
cleared storage, and an agent that simply does not use the page. The version
that enforces is a session key whose caps are checked where signing happens.
This console then becomes its UI. Exact shape:

```solidity
struct SpendPolicy {
    address[] allowlist;          // empty = fail-closed unless allowAny
    bool allowAnyRecipient;
    uint256 perTxLimit;           // micro-USDT integers, no floats
    uint256 rolling24hLimit;
    uint256 perRecipient24hLimit;
    uint256 approvalThreshold;    // at/above: owner co-sign required
    uint256 autoApprove24hLimit;  // anti-splitting cap on sub-threshold total
    uint48 validAfter;
    uint48 validUntil;            // session expiry
}
struct SpendEntry { address recipient; uint256 amount; uint48 at; }
```

The spend check sits in the smart account's `validateUserOp` (or a session-key
validator module): decode the call, require the target/amount to pass
`SpendPolicy` against the on-chain `SpendEntry[]` rolling window, and only
then return validation success. Entries are appended in the same validation
step that authorizes, so concurrent UserOps cannot race the caps, and a
reverted execution does not refund the approval. Amounts are integer
micro-USDT end to end. The owner key can revoke the session key at any time;
the agent key alone can never sign over the limit.
