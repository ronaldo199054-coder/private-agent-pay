// Agent spending policy: the guardrails an autonomous agent must pass before
// any payment is even attempted. Pure logic, no network, unit-testable.
//
// Hardened after external peer review (2026-12-16). Five fixes:
// 1. Fail-closed allowlist: an empty whitelist blocks every recipient unless
//    the operator explicitly turns on allowAnyRecipient.
// 2. Reserve-before-signing: check + reservation happen in one synchronous
//    step (reservePayment), and reserved amounts count against every limit,
//    so concurrent requests cannot race past a cap while one is signing or
//    waiting for human approval. Reservations expire if never settled.
// 3. Rolling 24h window instead of a calendar-day reset, so 23:59 + 00:01
//    cannot spend double the daily limit in two minutes.
// 4. Approval threshold: payments below the threshold auto-approve, at or
//    above it a human decides. All-or-nothing approval gets switched off.
// 5. Per-recipient cap (rolling 24h), so one bad/compromised recipient
//    cannot eat the whole daily budget.

export interface SpendingPolicy {
  /** Max amount for a single payment, in USDT. */
  perTxLimitUsdt: number;
  /** Max total committed (settled + reserved) in any rolling 24h, in USDT. */
  dailyLimitUsdt: number;
  /** Max total committed to one recipient in any rolling 24h, in USDT. */
  perRecipientDailyLimitUsdt: number;
  /** If true, payments at/above approvalThresholdUsdt need human approval. */
  requireApproval: boolean;
  /** Payments below this auto-approve; at or above it a human decides. */
  approvalThresholdUsdt: number;
  /** Max total auto-approved (sub-threshold) in rolling 24h before a human must approve. Anti-splitting. */
  autoApproveDailyLimitUsdt: number;
  /**
   * Explicit operator opt-in to pay recipients that are not whitelisted.
   * Default false: an empty whitelist blocks everyone (fail-closed).
   */
  allowAnyRecipient: boolean;
  /** Allowed recipient Pay Addresses. */
  whitelist: string[];
}

export interface PaymentRequest {
  recipientPayAddress: string;
  amountUsdt: number;
  /** What the agent is paying for, e.g. an API endpoint. */
  purpose: string;
}

export type PolicyDecision =
  | { status: "approved"; reason: string }
  | { status: "needs-approval"; reason: string }
  | { status: "rejected"; reason: string };

export interface LedgerEntry {
  id: string;
  recipientPayAddress: string;
  amountUsdt: number;
  /** Epoch ms when the amount was reserved/settled. */
  at: number;
  status: "reserved" | "settled";
  /** True when this entry was auto-approved below the threshold. */
  autoApproved?: boolean;
  needsApproval?: boolean;
  /** Reserved entries stop counting after this (epoch ms). Settled: null. */
  expiresAt: number | null;
}

export const MICRO = 1_000_000;
export const toMicro = (usdt: number) => Math.round(usdt * MICRO);
export const WINDOW_MS = 24 * 60 * 60 * 1000;
/** A reservation that is never settled or released frees its budget then. */
export const RESERVATION_TTL_MS = 10 * 60 * 1000;

/** Comparison key: trimmed + lowercased, so case variants are one recipient for caps and allowlist. Conservative: never merges distinct spenders into more budget. */
export function recipientKey(a: string): string { return a.trim().toLowerCase(); }

function countsTowardLimits(entry: LedgerEntry, now: number): boolean {
  if (now - entry.at >= WINDOW_MS) return false; // outside rolling 24h
  if (entry.status === "reserved" && entry.expiresAt !== null && now >= entry.expiresAt) {
    return false; // abandoned reservation
  }
  return true;
}

/** Settled + live-reserved total in the rolling 24h window. */
export function committedLast24h(ledger: LedgerEntry[], now = Date.now()): number {
  return ledger
    .filter((e) => countsTowardLimits(e, now))
    .reduce((sum, e) => sum + toMicro(e.amountUsdt), 0) / MICRO;
}

export function committedToRecipientLast24h(
  ledger: LedgerEntry[],
  recipientPayAddress: string,
  now = Date.now(),
): number {
  const recipient = recipientKey(recipientPayAddress);
  return ledger
    .filter((e) => recipientKey(e.recipientPayAddress) === recipient && countsTowardLimits(e, now))
    .reduce((sum, e) => sum + toMicro(e.amountUsdt), 0) / MICRO;
}

/** Drop entries that can never count again, to bound storage. */
export function pruneLedger(ledger: LedgerEntry[], now = Date.now()): LedgerEntry[] {
  return ledger.filter((e) => countsTowardLimits(e, now));
}

export function evaluatePolicy(
  policy: SpendingPolicy,
  request: PaymentRequest,
  ledger: LedgerEntry[],
  now = Date.now(),
): PolicyDecision {
  const recipient = request.recipientPayAddress.trim();
  if (!recipient) {
    return { status: "rejected", reason: "Recipient Pay Address is empty." };
  }
  if (!Number.isFinite(request.amountUsdt) || request.amountUsdt <= 0) {
    return { status: "rejected", reason: "Amount must be a finite number greater than 0." };
  }
  if (Math.abs(request.amountUsdt * 1e6 - Math.round(request.amountUsdt * 1e6)) > 1e-6) {
    return { status: "rejected", reason: "Amount has more than 6 decimal places; USDT supports 6." };
  }
  if (toMicro(request.amountUsdt) > toMicro(policy.perTxLimitUsdt)) {
    return {
      status: "rejected",
      reason: `Amount ${request.amountUsdt} USDT exceeds the per-transaction limit of ${policy.perTxLimitUsdt} USDT.`,
    };
  }
  // Fail-closed: not whitelisted means blocked, empty list included, unless
  // the operator explicitly opted into allow-any.
  if (!policy.allowAnyRecipient && !policy.whitelist.some((w) => recipientKey(w) === recipientKey(recipient))) {
    return {
      status: "rejected",
      reason:
        policy.whitelist.length === 0
          ? "Whitelist is empty and allow-any is off, so every recipient is blocked (fail-closed). Add the recipient or explicitly enable allow-any."
          : "Recipient is not on the whitelist.",
    };
  }
  const committed = committedLast24h(ledger, now);
  if (toMicro(committed) + toMicro(request.amountUsdt) > toMicro(policy.dailyLimitUsdt)) {
    return {
      status: "rejected",
      reason: `Rolling 24h limit would be exceeded: committed (settled + reserved) ${committed} + ${request.amountUsdt} > ${policy.dailyLimitUsdt} USDT.`,
    };
  }
  const toRecipient = committedToRecipientLast24h(ledger, recipient, now);
  if (toMicro(toRecipient) + toMicro(request.amountUsdt) > toMicro(policy.perRecipientDailyLimitUsdt)) {
    return {
      status: "rejected",
      reason: `Per-recipient 24h cap would be exceeded: already committed to this recipient ${toRecipient} + ${request.amountUsdt} > ${policy.perRecipientDailyLimitUsdt} USDT.`,
    };
  }
  const pendingCount = ledger.filter(e=>e.needsApproval && e.status==="reserved" && countsTowardLimits(e, now)).length;
  if (policy.requireApproval && request.amountUsdt >= policy.approvalThresholdUsdt && pendingCount >= 3) {
    return { status: "rejected", reason: "Too many pending approvals (max 3). Decide or let them expire before queueing more, so pending reservations cannot starve the daily budget." };
  }
  const autoCommitted = ledger.filter(e=>e.autoApproved && countsTowardLimits(e, now)).reduce((sum,e)=>sum+toMicro(e.amountUsdt),0)/MICRO;
  if (policy.requireApproval && request.amountUsdt < policy.approvalThresholdUsdt && toMicro(autoCommitted) + toMicro(request.amountUsdt) > toMicro(policy.autoApproveDailyLimitUsdt)) {
    return { status: "needs-approval", reason: `Sub-threshold auto-approvals already total ${autoCommitted} USDT in 24h; splitting payments does not bypass approval, so a human decides. Budget is reserved while you decide.` };
  }
  if (policy.requireApproval && request.amountUsdt >= policy.approvalThresholdUsdt) {
    return {
      status: "needs-approval",
      reason: `At or above the ${policy.approvalThresholdUsdt} USDT approval threshold, so a human decides. Budget is already reserved while you decide.`,
    };
  }
  return {
    status: "approved",
    reason:
      policy.requireApproval
        ? `Below the ${policy.approvalThresholdUsdt} USDT approval threshold and within all spending limits.`
        : "Within all spending limits.",
  };
}

export interface ReservationResult {
  decision: PolicyDecision;
  /** Ledger with the reservation appended (unchanged when rejected). */
  ledger: LedgerEntry[];
  /** Reservation id to settle/release later; null when rejected. */
  reservationId: string | null;
}

/**
 * Atomic check-and-reserve: evaluate and, unless rejected, immediately record
 * a reservation that counts against every limit. Callers must persist the
 * returned ledger before any signing or approval wait, then settle on success
 * or release on failure/denial. This is what makes the limits race-proof:
 * a second request evaluated afterwards already sees the first one's amount.
 */
function defaultMakeId(now: number): string {
  const c = globalThis.crypto as Crypto | undefined;
  return c && typeof c.randomUUID === "function"
    ? c.randomUUID()
    : `${now}-${Math.random().toString(36).slice(2)}`;
}

export function reservePayment(
  policy: SpendingPolicy,
  request: PaymentRequest,
  ledger: LedgerEntry[],
  now = Date.now(),
  makeId: () => string = () => defaultMakeId(now),
): ReservationResult {
  const pruned = pruneLedger(ledger, now);
  const decision = evaluatePolicy(policy, request, pruned, now);
  if (decision.status === "rejected") {
    return { decision, ledger: pruned, reservationId: null };
  }
  const entry: LedgerEntry = {
    id: makeId(),
    recipientPayAddress: request.recipientPayAddress.trim(),
    amountUsdt: request.amountUsdt,
    at: now,
    status: "reserved",
    autoApproved: decision.status === "approved",
    needsApproval: decision.status === "needs-approval",
    expiresAt: now + RESERVATION_TTL_MS,
  };
  return { decision, ledger: [...pruned, entry], reservationId: entry.id };
}

export function settleReservation(
  ledger: LedgerEntry[],
  reservationId: string,
): LedgerEntry[] {
  return ledger.map((e) =>
    e.id === reservationId ? { ...e, status: "settled" as const, expiresAt: null } : e,
  );
}

export function releaseReservation(
  ledger: LedgerEntry[],
  reservationId: string,
): LedgerEntry[] {
  return ledger.filter((e) => e.id !== reservationId);
}

// ---------------------------------------------------------------------------
// Persistence (localStorage), with v1 migration
// ---------------------------------------------------------------------------

const POLICY_KEY = "agent-private-pay.policy.v2";
const LEDGER_KEY = "agent-private-pay.ledger.v2";
const LEGACY_POLICY_KEY = "agent-private-pay.policy.v1";
const LEGACY_SPENT_KEY = "agent-private-pay.spent.v1";

export const DEFAULT_POLICY: SpendingPolicy = {
  perTxLimitUsdt: 1,
  dailyLimitUsdt: 5,
  perRecipientDailyLimitUsdt: 2,
  requireApproval: true,
  approvalThresholdUsdt: 0.5,
  autoApproveDailyLimitUsdt: 2,
  allowAnyRecipient: false,
  whitelist: [],
};

interface LegacyPolicy {
  perTxLimitUsdt?: number;
  dailyLimitUsdt?: number;
  requireApproval?: boolean;
  whitelist?: string[];
}

export function loadPolicy(): SpendingPolicy {
  try {
    const raw = localStorage.getItem(POLICY_KEY);
    if (raw) return { ...DEFAULT_POLICY, ...(JSON.parse(raw) as Partial<SpendingPolicy>) };
    const legacyRaw = localStorage.getItem(LEGACY_POLICY_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as LegacyPolicy;
      return {
        ...DEFAULT_POLICY,
        perTxLimitUsdt: legacy.perTxLimitUsdt ?? DEFAULT_POLICY.perTxLimitUsdt,
        dailyLimitUsdt: legacy.dailyLimitUsdt ?? DEFAULT_POLICY.dailyLimitUsdt,
        requireApproval: legacy.requireApproval ?? DEFAULT_POLICY.requireApproval,
        whitelist: legacy.whitelist ?? [],
        // v1 treated an empty whitelist as allow-any. The fail-closed fix
        // deliberately does not carry that over: allow-any starts off and
        // the operator must turn it on explicitly.
        allowAnyRecipient: false,
      };
    }
    return { ...DEFAULT_POLICY };
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

export function savePolicy(policy: SpendingPolicy): void {
  localStorage.setItem(POLICY_KEY, JSON.stringify(policy));
}

export function loadLedger(now = Date.now()): LedgerEntry[] {
  try {
    const raw = localStorage.getItem(LEDGER_KEY);
    if (raw) return pruneLedger(JSON.parse(raw) as LedgerEntry[], now);
    // Migrate the v1 calendar-day total conservatively: it counts against the
    // rolling window from now, attributed to no real recipient.
    const legacyRaw = localStorage.getItem(LEGACY_SPENT_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as { date: string; total: number };
      const today = new Date(now).toISOString().slice(0, 10);
      if (legacy.date === today && legacy.total > 0) {
        return [
          {
            id: "migrated-v1-spent",
            recipientPayAddress: "(migrated v1 daily total)",
            amountUsdt: legacy.total,
            at: now,
            status: "settled",
            expiresAt: null,
          },
        ];
      }
    }
    return [];
  } catch {
    return [];
  }
}

export function saveLedger(ledger: LedgerEntry[]): void {
  localStorage.setItem(LEDGER_KEY, JSON.stringify(ledger));
}

/** Single-use approval consumption: only a live reserved entry can be consumed, exactly once. Replay/expired/unknown returns null. Call inside the ledger lock with a freshly read ledger. */
export function consumeReservation(ledger: LedgerEntry[], reservationId: string, now = Date.now()): LedgerEntry[] | null {
  const e = ledger.find(x => x.id === reservationId);
  if (!e || e.status !== "reserved" || (e.expiresAt !== null && now >= e.expiresAt)) return null;
  return ledger.map(x => x.id === reservationId ? { ...x, status: "settled" as const, expiresAt: null } : x);
}
