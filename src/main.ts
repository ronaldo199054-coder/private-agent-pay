import "./style.css";
import { createPublicClient, defineChain, formatEther, http, isAddress } from "viem";
import {
  setupMixTunnel,
  disconnectMixTunnel,
  mixFetch,
  getTunnelState,
} from "@nymproject/mix-fetch";
import {
  createUserKeyringFromIkm,
  getPayAddressFromKeyring,
  isValidPayAddress,
} from "@anomaorg/anoma-app-sdk";
import { BSC_TESTNET, IP_ECHO_URL, loadAnomaPayConfig } from "./config";
import {
  committedLast24h,
  loadLedger,
  loadPolicy,
  releaseReservation,
  consumeReservation,
  reservePayment,
  saveLedger,
  savePolicy,
  type LedgerEntry,
  type PaymentRequest,
  type SpendingPolicy,
} from "./policy";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type TunnelStatus = "down" | "connecting" | "up" | "error";

interface RouteLogEntry {
  time: string;
  route: "direct" | "mixnet";
  target: string;
  latencyMs: number | null;
  result: string;
  ok: boolean;
}

const state = {
  tunnel: "down" as TunnelStatus,
  tunnelMs: null as number | null,
  directIp: null as string | null,
  mixnetIp: null as string | null,
  log: [] as RouteLogEntry[],
  policy: loadPolicy(),
  ledger: loadLedger() as LedgerEntry[],
  payAddress: null as string | null,
  pendingApproval: null as { request: PaymentRequest; reservationId: string } | null,
};

const anomaConfig = loadAnomaPayConfig();

const bscTestnet = defineChain({
  id: BSC_TESTNET.chainId,
  name: BSC_TESTNET.name,
  nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
  rpcUrls: { default: { http: [BSC_TESTNET.rpcUrl] } },
  blockExplorers: { default: { name: "BscScan Testnet", url: BSC_TESTNET.explorer } },
  testnet: true,
});

// The whole point of the Nym track: every JSON-RPC call this app makes goes
// through the mixnet. viem's http transport accepts a custom fetchFn.
const mixnetClient = createPublicClient({
  chain: bscTestnet,
  transport: http(BSC_TESTNET.rpcUrl, {
    fetchFn: (input, init) => mixFetch(input as string, init),
  }),
});

const directClient = createPublicClient({
  chain: bscTestnet,
  transport: http(BSC_TESTNET.rpcUrl),
});

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const app = document.querySelector<HTMLDivElement>("#app")!;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function logRoute(entry: RouteLogEntry): void {
  state.log.unshift(entry);
  renderLog();
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - t0) };
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

app.innerHTML = `
  <header>
    <h1>Agent Private Pay Console</h1>
    <p class="subtitle">
      An AI agent that pays for API calls privately: payment amounts and
      counterparties hidden by AnomaPay, network metadata hidden by the Nym mixnet.
      Built for the BNB Chain Privacy Hackathon (AnomaPay + Nym tracks).
    </p>
    <div class="pills">
      <span class="pill" id="pill-tunnel">mixnet tunnel: down</span>
      <span class="pill" id="pill-anoma"></span>
      <span class="pill">chain: BSC testnet (97) for RPC demo</span>
    </div>
  </header>

  <section class="panel" id="panel-nym">
    <h2>1 · Network privacy — Nym mixnet <span class="tag live">live</span></h2>
    <p>
      Every RPC and API request below can be routed through the Nym mixnet, so the
      RPC provider and API server see the mixnet exit gateway's IP — not the agent's.
      The routing report proves it: compare the exit IP and latency, direct vs mixnet.
    </p>
    <div class="row">
      <button id="btn-tunnel">Connect mixnet tunnel</button>
      <button id="btn-ip" disabled>Compare exit IP (direct vs mixnet)</button>
      <span class="hint" id="tunnel-hint">First connection takes ~30s (gateway registration).</span>
    </div>
    <div class="grid2">
      <div class="card">
        <h3>Exit IP comparison</h3>
        <table>
          <tr><td>Direct</td><td class="mono" id="ip-direct">—</td></tr>
          <tr><td>Via mixnet</td><td class="mono" id="ip-mixnet">—</td></tr>
          <tr><td>Verdict</td><td id="ip-verdict">not measured yet</td></tr>
        </table>
      </div>
      <div class="card">
        <h3>BSC testnet RPC</h3>
        <div class="row">
          <button id="btn-block" disabled>eth_blockNumber via mixnet</button>
          <button id="btn-block-direct">eth_blockNumber direct</button>
        </div>
        <div class="row">
          <input id="input-address" placeholder="0x… address for balance check" size="44" />
          <button id="btn-balance" disabled>Balance via mixnet</button>
        </div>
        <p class="mono" id="rpc-result">—</p>
      </div>
    </div>
    <h3>Routing report</h3>
    <table class="log">
      <thead><tr><th>Time</th><th>Route</th><th>Target</th><th>Latency</th><th>Result</th></tr></thead>
      <tbody id="log-body"><tr><td colspan="5" class="hint">No requests yet.</td></tr></tbody>
    </table>
  </section>

  <section class="panel" id="panel-policy">
    <h2>2 · Agent spending controls <span class="tag live">live</span></h2>
    <p>
      An autonomous agent with a wallet needs hard limits. Every payment request is
      checked against this policy before anything is signed or sent.
    </p>
    <div class="grid2">
      <div class="card">
        <h3>Policy</h3>
        <label>Per-transaction limit (USDT)
          <input id="policy-pertx" type="number" min="0" step="0.1" /></label>
        <label>Rolling 24h limit (USDT, settled + reserved)
          <input id="policy-daily" type="number" min="0" step="0.5" /></label>
        <label>Per-recipient rolling 24h cap (USDT)
          <input id="policy-per-recipient" type="number" min="0" step="0.5" /></label>
        <label class="check">
          <input id="policy-approval" type="checkbox" />
          Require human approval at or above the threshold</label>
        <label>Approval threshold (USDT, below this auto-approves)
          <input id="policy-threshold" type="number" min="0" step="0.1" /></label>
        <label class="check">
          <input id="policy-allow-any" type="checkbox" />
          Allow any recipient (off = empty whitelist blocks everyone, fail-closed)</label>
        <label>Whitelisted recipient Pay Addresses (one per line)
          <textarea id="policy-whitelist" rows="3"></textarea></label>
        <button id="btn-policy-save">Save policy</button>
        <p class="hint" id="policy-spent"></p>
      </div>
      <div class="card">
        <h3>Simulate an agent payment request</h3>
        <label>Recipient Pay Address
          <input id="req-recipient" placeholder="Pay Address of the API provider" /></label>
        <label>Amount (USDT)
          <input id="req-amount" type="number" min="0" step="0.1" value="0.5" /></label>
        <label>Purpose
          <input id="req-purpose" value="Pay-per-call data API" /></label>
        <button id="btn-request">Agent requests payment</button>
        <div id="request-result"></div>
      </div>
    </div>
  </section>

  <section class="panel" id="panel-anoma">
    <h2>3 · Private payment — AnomaPay <span class="tag pending" id="anoma-tag"></span></h2>
    <p>
      The agent's AnomaPay identity is a four-key keyring; its Pay Address is what
      API providers get paid to. Keyring generation below runs locally with the real
      <span class="mono">@anomaorg/anoma-app-sdk</span>. The shielded transfer itself is
      proven and settled by Heliax's backend — that step needs backend credentials
      (see README, "Current status") and is <strong>not</strong> faked here.
    </p>
    <div class="row">
      <button id="btn-keyring">Generate agent keyring + Pay Address</button>
      <span class="hint">Random local identity for demo; keys never leave this browser tab.</span>
    </div>
    <p class="mono wrap" id="pay-address">—</p>
    <ol class="flow">
      <li><strong>Mint (shield)</strong> — USDT moves from the agent's EVM wallet into a private resource via Permit2 + forwarder contract.</li>
      <li><strong>Transfer</strong> — shielded → shielded to the provider's Pay Address. Amount and counterparty are not visible on-chain.</li>
      <li><strong>Burn (unshield)</strong> — the provider withdraws to its own EVM wallet.</li>
    </ol>
    <p class="hint" id="anoma-status"></p>
  </section>

  <footer>
    <p>
      What stays private: payment amount, sender/receiver link (AnomaPay shielded
      transfer), agent IP and request timing metadata (Nym mixnet).
      What remains visible: shield/unshield boundary addresses and amounts, and the
      fact that a request happened. See README for the full privacy model.
    </p>
  </footer>
`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderTunnel(): void {
  const pill = $("pill-tunnel");
  pill.textContent = `mixnet tunnel: ${state.tunnel}${
    state.tunnelMs !== null && state.tunnel === "up"
      ? ` (built in ${(state.tunnelMs / 1000).toFixed(1)}s)`
      : ""
  }`;
  pill.className = `pill ${state.tunnel === "up" ? "ok" : state.tunnel === "error" ? "bad" : ""}`;
  const up = state.tunnel === "up";
  ($("btn-ip") as HTMLButtonElement).disabled = !up;
  ($("btn-block") as HTMLButtonElement).disabled = !up;
  ($("btn-balance") as HTMLButtonElement).disabled = !up;
  ($("btn-tunnel") as HTMLButtonElement).textContent =
    state.tunnel === "up"
      ? "Disconnect tunnel"
      : state.tunnel === "connecting"
        ? "Connecting…"
        : "Connect mixnet tunnel";
  ($("btn-tunnel") as HTMLButtonElement).disabled = state.tunnel === "connecting";
}

function renderIps(): void {
  $("ip-direct").textContent = state.directIp ?? "—";
  $("ip-mixnet").textContent = state.mixnetIp ?? "—";
  const verdict = $("ip-verdict");
  if (state.directIp && state.mixnetIp) {
    verdict.textContent =
      state.directIp !== state.mixnetIp
        ? "different exit IPs — traffic really goes through the mixnet"
        : "same IP — routing NOT proven";
    verdict.className = state.directIp !== state.mixnetIp ? "ok-text" : "bad-text";
  }
}

function renderLog(): void {
  const body = $("log-body");
  body.innerHTML = "";
  if (state.log.length === 0) {
    body.innerHTML = `<tr><td colspan="5" class="hint">No requests yet.</td></tr>`;
    return;
  }
  for (const entry of state.log.slice(0, 20)) {
    const tr = el("tr");
    tr.append(
      el("td", undefined, entry.time),
      el("td", entry.route === "mixnet" ? "ok-text" : undefined, entry.route),
      el("td", "mono", entry.target),
      el("td", undefined, entry.latencyMs === null ? "—" : `${entry.latencyMs} ms`),
      el("td", entry.ok ? undefined : "bad-text", entry.result),
    );
    body.append(tr);
  }
}

function renderPolicy(): void {
  ($("policy-pertx") as HTMLInputElement).value = String(state.policy.perTxLimitUsdt);
  ($("policy-daily") as HTMLInputElement).value = String(state.policy.dailyLimitUsdt);
  ($("policy-per-recipient") as HTMLInputElement).value = String(
    state.policy.perRecipientDailyLimitUsdt,
  );
  ($("policy-approval") as HTMLInputElement).checked = state.policy.requireApproval;
  ($("policy-threshold") as HTMLInputElement).value = String(
    state.policy.approvalThresholdUsdt,
  );
  ($("policy-allow-any") as HTMLInputElement).checked = state.policy.allowAnyRecipient;
  ($("policy-whitelist") as HTMLTextAreaElement).value = state.policy.whitelist.join("\n");
  $("policy-spent").textContent =
    `Committed last 24h (settled + reserved, recorded locally): ` +
    `${committedLast24h(state.ledger).toFixed(2)} / ${state.policy.dailyLimitUsdt} USDT`;
}

function renderAnoma(): void {
  const pill = $("pill-anoma");
  const tag = $("anoma-tag");
  const status = $("anoma-status");
  if (anomaConfig.configured) {
    pill.textContent = "AnomaPay backend: configured";
    pill.className = "pill ok";
    tag.textContent = "backend configured";
    tag.className = "tag live";
    status.textContent =
      "Backend endpoints are configured via .env.local. Transfer execution wiring is the next step.";
  } else {
    pill.textContent = "AnomaPay backend: awaiting Heliax credentials";
    pill.className = "pill warn";
    tag.textContent = "local SDK live · transfer awaiting credentials";
    tag.className = "tag pending";
    status.textContent =
      "Status: keyring/Pay Address generation is real and local. Shielded transfer execution " +
      "is blocked on Heliax backend credentials (docs: “contact Heliax for credentials”) and " +
      "AnomaPay is deployed on BSC mainnet only. No fake transfer is shown.";
  }
}

// ---------------------------------------------------------------------------
// Actions: Nym tunnel + RPC
// ---------------------------------------------------------------------------

$("btn-tunnel").addEventListener("click", async () => {
  if (state.tunnel === "up") {
    await disconnectMixTunnel().catch(() => undefined);
    state.tunnel = "down";
    state.tunnelMs = null;
    $("tunnel-hint").textContent = "Tunnel disconnected.";
    renderTunnel();
    return;
  }
  state.tunnel = "connecting";
  $("tunnel-hint").textContent = "Registering with a gateway and discovering an exit (IPR)…";
  renderTunnel();
  try {
    const { ms } = await timed(() => setupMixTunnel());
    state.tunnel = "up";
    state.tunnelMs = ms;
    $("tunnel-hint").textContent = `Tunnel up in ${(ms / 1000).toFixed(1)}s. State: ${JSON.stringify(getTunnelState())}`;
    logRoute({
      time: new Date().toLocaleTimeString(),
      route: "mixnet",
      target: "nym mixnet tunnel setup",
      latencyMs: ms,
      result: "tunnel ready",
      ok: true,
    });
  } catch (err) {
    state.tunnel = "error";
    $("tunnel-hint").textContent = `Tunnel failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  renderTunnel();
});

$("btn-ip").addEventListener("click", async () => {
  const btn = $("btn-ip") as HTMLButtonElement;
  btn.disabled = true;
  try {
    const direct = await timed(async () => (await fetch(IP_ECHO_URL)).text());
    state.directIp = direct.value.trim();
    logRoute({
      time: new Date().toLocaleTimeString(),
      route: "direct",
      target: IP_ECHO_URL,
      latencyMs: direct.ms,
      result: `exit IP ${state.directIp}`,
      ok: true,
    });
    const mix = await timed(async () => {
      let lastErr: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          return (await mixFetch(IP_ECHO_URL, { signal: AbortSignal.timeout(90_000) })).text();
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr;
    });
    state.mixnetIp = mix.value.trim();
    logRoute({
      time: new Date().toLocaleTimeString(),
      route: "mixnet",
      target: IP_ECHO_URL,
      latencyMs: mix.ms,
      result: `exit IP ${state.mixnetIp}`,
      ok: true,
    });
  } catch (err) {
    logRoute({
      time: new Date().toLocaleTimeString(),
      route: "mixnet",
      target: IP_ECHO_URL,
      latencyMs: null,
      result: `error: ${err instanceof Error ? err.message : String(err)}`,
      ok: false,
    });
  }
  renderIps();
  btn.disabled = state.tunnel !== "up";
});

async function blockNumber(route: "direct" | "mixnet"): Promise<void> {
  const client = route === "mixnet" ? mixnetClient : directClient;
  try {
    const { value, ms } = await timed(() => client.getBlockNumber());
    $("rpc-result").textContent =
      `BSC testnet block ${value} via ${route} (${ms} ms)`;
    logRoute({
      time: new Date().toLocaleTimeString(),
      route,
      target: `${BSC_TESTNET.rpcUrl} eth_blockNumber`,
      latencyMs: ms,
      result: `block ${value}`,
      ok: true,
    });
  } catch (err) {
    $("rpc-result").textContent = `RPC error (${route}): ${err instanceof Error ? err.message : String(err)}`;
    logRoute({
      time: new Date().toLocaleTimeString(),
      route,
      target: `${BSC_TESTNET.rpcUrl} eth_blockNumber`,
      latencyMs: null,
      result: `error: ${err instanceof Error ? err.message : String(err)}`,
      ok: false,
    });
  }
}

$("btn-block").addEventListener("click", () => void blockNumber("mixnet"));
$("btn-block-direct").addEventListener("click", () => void blockNumber("direct"));

$("btn-balance").addEventListener("click", async () => {
  const address = ($("input-address") as HTMLInputElement).value.trim();
  if (!isAddress(address)) {
    $("rpc-result").textContent = "Enter a valid 0x address first.";
    return;
  }
  try {
    const { value, ms } = await timed(() =>
      mixnetClient.getBalance({ address }),
    );
    $("rpc-result").textContent =
      `Balance of ${address}: ${formatEther(value)} tBNB via mixnet (${ms} ms)`;
    logRoute({
      time: new Date().toLocaleTimeString(),
      route: "mixnet",
      target: `${BSC_TESTNET.rpcUrl} eth_getBalance`,
      latencyMs: ms,
      result: `${formatEther(value)} tBNB`,
      ok: true,
    });
  } catch (err) {
    $("rpc-result").textContent = `RPC error: ${err instanceof Error ? err.message : String(err)}`;
  }
});

// ---------------------------------------------------------------------------
// Actions: spending policy + payment request
// ---------------------------------------------------------------------------

$("btn-policy-save").addEventListener("click", () => {
  const policy: SpendingPolicy = {
    perTxLimitUsdt: Number(($("policy-pertx") as HTMLInputElement).value) || 0,
    dailyLimitUsdt: Number(($("policy-daily") as HTMLInputElement).value) || 0,
    perRecipientDailyLimitUsdt:
      Number(($("policy-per-recipient") as HTMLInputElement).value) || 0,
    requireApproval: ($("policy-approval") as HTMLInputElement).checked,
    approvalThresholdUsdt: Number(($("policy-threshold") as HTMLInputElement).value) || 0,
    autoApproveDailyLimitUsdt: state.policy.autoApproveDailyLimitUsdt ?? 2,
    allowAnyRecipient: ($("policy-allow-any") as HTMLInputElement).checked,
    whitelist: ($("policy-whitelist") as HTMLTextAreaElement).value
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  };
  state.policy = policy;
  savePolicy(policy);
  renderPolicy();
  $("policy-spent").textContent += " · policy saved";
});

function showRequestResult(html: string, actions?: () => void): void {
  const box = $("request-result");
  box.innerHTML = html;
  actions?.();
}

function releaseAndPersist(reservationId: string): void {
  state.ledger = releaseReservation(state.ledger, reservationId);
  saveLedger(state.ledger);
  renderPolicy();
}

function executeApproved(request: PaymentRequest, reservationId: string): void {
  // Honest boundary: the budget was reserved before this point (that part is
  // real), but the shielded transfer cannot execute until Heliax backend
  // credentials exist. No money moves, so the reservation is released rather
  // than settled — it must not count against the limits afterwards.
  releaseAndPersist(reservationId);
  if (!anomaConfig.configured) {
    showRequestResult(
      `<p class="warn-text"><strong>Approved by policy, budget reserved — but not executed.</strong>
       The AnomaPay shielded transfer needs Heliax backend credentials, which are
       still pending. The reservation was released, so the amount does <em>not</em>
       count against the rolling 24h limit. Recipient: <span class="mono">${request.recipientPayAddress.slice(0, 24)}…</span>,
       ${request.amountUsdt} USDT for “${request.purpose}”.</p>`,
    );
    return;
  }
  showRequestResult(
    `<p class="ok-text">Backend configured — transfer execution wiring pending in this build. Reservation released; nothing was charged.</p>`,
  );
}

$("btn-request").addEventListener("click", async () => {
  const request: PaymentRequest = {
    recipientPayAddress: ($("req-recipient") as HTMLInputElement).value.trim(),
    amountUsdt: Number(($("req-amount") as HTMLInputElement).value),
    purpose: ($("req-purpose") as HTMLInputElement).value.trim(),
  };
  if (request.recipientPayAddress && !isValidPayAddress(request.recipientPayAddress)) {
    showRequestResult(
      `<p class="bad-text"><strong>Rejected:</strong> recipient is not a valid AnomaPay Pay Address (checked locally with the SDK).</p>`,
    );
    return;
  }
  // Reserve-before-signing: check and reservation are one synchronous step,
  // persisted immediately, so a second request (or a double-click) already
  // sees this amount committed against every cap.
  // Cross-tab lock: re-read the ledger inside an exclusive Web Lock so two
  // tabs cannot both read 0 and reserve against the same budget.
  const runReserve = () => {
    const fresh = loadLedger();
    const r = reservePayment(state.policy, request, fresh);
    state.ledger = r.ledger;
    saveLedger(state.ledger);
    return r;
  };
  const { decision, reservationId } = navigator.locks
    ? await navigator.locks.request("agent-private-pay-ledger", runReserve)
    : runReserve();
  renderPolicy();
  if (decision.status === "rejected" || reservationId === null) {
    showRequestResult(`<p class="bad-text"><strong>Rejected by policy:</strong> ${decision.reason}</p>`);
    return;
  }
  if (decision.status === "needs-approval") {
    state.pendingApproval = { request, reservationId };
    showRequestResult(
      `<p class="warn-text"><strong>Needs your approval:</strong> ${decision.reason}<br/>
       ${request.amountUsdt} USDT → <span class="mono">${request.recipientPayAddress.slice(0, 24)}…</span>
       for “${request.purpose}”.</p>
       <div class="row">
         <button id="btn-approve">Approve</button>
         <button id="btn-deny">Deny</button>
       </div>`,
      () => {
        $("btn-approve").addEventListener("click", async () => {
          const pending = state.pendingApproval;
          state.pendingApproval = null;
          if (!pending) return;
          const consume = () => {
            const fresh = loadLedger();
            const consumed = consumeReservation(fresh, pending.reservationId);
            if (consumed) { state.ledger = consumed; saveLedger(state.ledger); }
            return consumed;
          };
          const consumed = navigator.locks ? await navigator.locks.request("agent-private-pay-ledger", consume) : consume();
          if (!consumed) { showRequestResult(`<p class="bad-text"><strong>Approval expired or already used.</strong> Nothing was executed.</p>`); renderPolicy(); return; }
          executeApproved(pending.request, pending.reservationId);
        });
        $("btn-deny").addEventListener("click", () => {
          const pending = state.pendingApproval;
          state.pendingApproval = null;
          if (pending) releaseAndPersist(pending.reservationId);
          showRequestResult(`<p class="bad-text"><strong>Denied by human.</strong> Reservation released, no payment attempted.</p>`);
        });
      },
    );
    return;
  }
  executeApproved(request, reservationId);
});

// ---------------------------------------------------------------------------
// Actions: AnomaPay keyring
// ---------------------------------------------------------------------------

$("btn-keyring").addEventListener("click", () => {
  try {
    // Demo identity: fresh random input key material, kept only in this tab's
    // memory. A production agent would derive this from a passkey or wallet
    // signature (SDK supports both) and store it in a secrets manager.
    const ikm = crypto.getRandomValues(new Uint8Array(32));
    const keyring = createUserKeyringFromIkm(ikm, "agent-private-pay-console");
    state.payAddress = getPayAddressFromKeyring(keyring);
    $("pay-address").textContent = `Agent Pay Address: ${state.payAddress}`;
    const recipient = $("req-recipient") as HTMLInputElement;
    if (!recipient.value) recipient.value = state.payAddress;
  } catch (err) {
    $("pay-address").textContent = `Keyring generation failed: ${err instanceof Error ? err.message : String(err)}`;
  }
});

// ---------------------------------------------------------------------------

renderTunnel();
renderIps();
renderLog();
renderPolicy();
renderAnoma();
