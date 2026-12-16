// Agent spending policy: the guardrails an autonomous agent must pass before
// any payment is even attempted. Pure logic, no network, unit-testable.

export interface SpendingPolicy {
  /** Max amount for a single payment, in USDT. */
  perTxLimitUsdt: number;
  /** Max total per calendar day, in USDT. */
  dailyLimitUsdt: number;
  /** If true, every payment needs explicit human approval in the UI. */
  requireApproval: boolean;
  /** Allowed recipient Pay Addresses. Empty list = allow any (not recommended). */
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

export function evaluatePolicy(
  policy: SpendingPolicy,
  request: PaymentRequest,
  spentTodayUsdt: number,
): PolicyDecision {
  if (!request.recipientPayAddress.trim()) {
    return { status: "rejected", reason: "Recipient Pay Address is empty." };
  }
  if (!(request.amountUsdt > 0)) {
    return { status: "rejected", reason: "Amount must be greater than 0." };
  }
  if (request.amountUsdt > policy.perTxLimitUsdt) {
    return {
      status: "rejected",
      reason: `Amount ${request.amountUsdt} USDT exceeds the per-transaction limit of ${policy.perTxLimitUsdt} USDT.`,
    };
  }
  if (spentTodayUsdt + request.amountUsdt > policy.dailyLimitUsdt) {
    return {
      status: "rejected",
      reason: `Daily limit would be exceeded: spent ${spentTodayUsdt} + ${request.amountUsdt} > ${policy.dailyLimitUsdt} USDT.`,
    };
  }
  if (
    policy.whitelist.length > 0 &&
    !policy.whitelist.includes(request.recipientPayAddress.trim())
  ) {
    return {
      status: "rejected",
      reason: "Recipient is not on the whitelist.",
    };
  }
  if (policy.requireApproval) {
    return {
      status: "needs-approval",
      reason: "Within limits, but policy requires human approval for every payment.",
    };
  }
  return { status: "approved", reason: "Within all spending limits." };
}

const STORAGE_KEY = "agent-private-pay.policy.v1";
const SPENT_KEY = "agent-private-pay.spent.v1";

export const DEFAULT_POLICY: SpendingPolicy = {
  perTxLimitUsdt: 1,
  dailyLimitUsdt: 5,
  requireApproval: true,
  whitelist: [],
};

export function loadPolicy(): SpendingPolicy {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_POLICY };
    return { ...DEFAULT_POLICY, ...(JSON.parse(raw) as Partial<SpendingPolicy>) };
  } catch {
    return { ...DEFAULT_POLICY };
  }
}

export function savePolicy(policy: SpendingPolicy): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(policy));
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function loadSpentToday(): number {
  try {
    const raw = localStorage.getItem(SPENT_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { date: string; total: number };
    return parsed.date === todayKey() ? parsed.total : 0;
  } catch {
    return 0;
  }
}

export function recordSpent(amountUsdt: number): number {
  const total = loadSpentToday() + amountUsdt;
  localStorage.setItem(SPENT_KEY, JSON.stringify({ date: todayKey(), total }));
  return total;
}
