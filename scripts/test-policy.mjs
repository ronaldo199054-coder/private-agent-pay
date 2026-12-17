// Unit tests for the spending-policy engine: `npm run test:policy`
// Covers the five peer-review fixes (2026-12-16): fail-closed allowlist,
// reserve-before-signing, rolling 24h window, approval threshold,
// per-recipient cap.
import assert from "node:assert/strict";
import {
  DEFAULT_POLICY,
  WINDOW_MS,
  committedLast24h,
  consumeReservation,
  evaluatePolicy,
  releaseReservation,
  reservePayment,
  settleReservation,
} from "../src/policy.ts";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const ALICE = "pay-alice";
const BOB = "pay-bob";
const req = (recipientPayAddress, amountUsdt) => ({
  recipientPayAddress,
  amountUsdt,
  purpose: "api",
});
let seq = 0;
const ids = () => `res-${++seq}`;

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

// 1. Fail-closed allowlist
check("empty whitelist blocks everyone by default", () => {
  const d = evaluatePolicy({ ...DEFAULT_POLICY }, req(ALICE, 0.1), [], NOW);
  assert.equal(d.status, "rejected");
  assert.match(d.reason, /fail-closed/);
});
check("explicit allow-any opt-in unblocks", () => {
  const p = { ...DEFAULT_POLICY, allowAnyRecipient: true };
  assert.equal(evaluatePolicy(p, req(ALICE, 0.1), [], NOW).status, "approved");
});
check("whitelisted recipient passes, stranger blocked", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE] };
  assert.equal(evaluatePolicy(p, req(ALICE, 0.1), [], NOW).status, "approved");
  assert.equal(evaluatePolicy(p, req(BOB, 0.1), [], NOW).status, "rejected");
});

// 4. Approval threshold (0.5 default)
check("below threshold auto-approves, at threshold needs a human", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE] };
  assert.equal(evaluatePolicy(p, req(ALICE, 0.49), [], NOW).status, "approved");
  assert.equal(evaluatePolicy(p, req(ALICE, 0.5), [], NOW).status, "needs-approval");
  assert.equal(evaluatePolicy(p, req(ALICE, 0.9), [], NOW).status, "needs-approval");
});

// 2. Reserve-before-signing: a live reservation counts against the caps, so a
// second concurrent request cannot race past them.
check("reservation blocks a concurrent request that would bust the cap", () => {
  const p = {
    ...DEFAULT_POLICY,
    whitelist: [ALICE, BOB],
    dailyLimitUsdt: 5,
    perRecipientDailyLimitUsdt: 5,
    perTxLimitUsdt: 5,
    requireApproval: false,
  };
  const first = reservePayment(p, req(ALICE, 4), [], NOW, ids);
  assert.equal(first.decision.status, "approved");
  assert.ok(first.reservationId);
  // Second request evaluated while the first is still "signing":
  const second = reservePayment(p, req(BOB, 4), first.ledger, NOW, ids);
  assert.equal(second.decision.status, "rejected");
  assert.equal(second.reservationId, null);
  // Releasing the first (signing failed) frees the budget again.
  const freed = releaseReservation(first.ledger, first.reservationId);
  assert.equal(reservePayment(p, req(BOB, 4), freed, NOW, ids).decision.status, "approved");
});
check("needs-approval also reserves, so the wait cannot be raced", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE], perRecipientDailyLimitUsdt: 0.6 };
  const first = reservePayment(p, req(ALICE, 0.5), [], NOW, ids);
  assert.equal(first.decision.status, "needs-approval");
  const second = reservePayment(p, req(ALICE, 0.5), first.ledger, NOW, ids);
  assert.equal(second.decision.status, "rejected"); // per-recipient cap sees the reservation
});
check("abandoned reservation expires and frees budget", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE], requireApproval: false };
  const first = reservePayment(p, req(ALICE, 1), [], NOW, ids);
  assert.equal(committedLast24h(first.ledger, NOW), 1);
  const later = NOW + 11 * 60 * 1000; // past the 10-minute TTL
  assert.equal(committedLast24h(first.ledger, later), 0);
});
check("settled reservation keeps counting after the TTL", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE], requireApproval: false };
  const first = reservePayment(p, req(ALICE, 1), [], NOW, ids);
  const settled = settleReservation(first.ledger, first.reservationId);
  assert.equal(committedLast24h(settled, NOW + 60 * 60 * 1000), 1);
});

// 3. Rolling 24h window, not calendar day
check("spend 23h ago still counts; spend 25h ago does not", () => {
  const p = {
    ...DEFAULT_POLICY,
    whitelist: [ALICE],
    dailyLimitUsdt: 5,
    perRecipientDailyLimitUsdt: 5,
    perTxLimitUsdt: 5,
    requireApproval: false,
  };
  const entry = (at) => ({
    id: `e-${at}`,
    recipientPayAddress: ALICE,
    amountUsdt: 4.5,
    at,
    status: "settled",
    expiresAt: null,
  });
  // 23:59 spend checked at 00:01 next day = 2 minutes later, still counted.
  assert.equal(
    evaluatePolicy(p, req(ALICE, 1), [entry(NOW - 2 * 60 * 1000)], NOW).status,
    "rejected",
  );
  assert.equal(
    evaluatePolicy(p, req(ALICE, 1), [entry(NOW - 23 * 60 * 60 * 1000)], NOW).status,
    "rejected",
  );
  assert.equal(
    evaluatePolicy(p, req(ALICE, 1), [entry(NOW - WINDOW_MS - 1000)], NOW).status,
    "approved",
  );
});

// 5. Per-recipient cap
check("one recipient cannot eat the whole daily budget", () => {
  const p = {
    ...DEFAULT_POLICY,
    whitelist: [ALICE, BOB],
    dailyLimitUsdt: 5,
    perRecipientDailyLimitUsdt: 2,
    perTxLimitUsdt: 5,
    requireApproval: false,
  };
  const ledger = [
    {
      id: "e1",
      recipientPayAddress: ALICE,
      amountUsdt: 1.8,
      at: NOW,
      status: "settled",
      expiresAt: null,
    },
  ];
  assert.equal(evaluatePolicy(p, req(ALICE, 0.5), ledger, NOW).status, "rejected");
  assert.equal(evaluatePolicy(p, req(BOB, 0.5), ledger, NOW).status, "approved");
});


check("bad amounts rejected: -2, NaN, empty(0), 1e3 over limit, 7 decimals", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE] };
  for (const a of [-2, NaN, 0, Infinity, 0.1234567]) assert.equal(evaluatePolicy(p, req(ALICE, a), [], NOW).status, "rejected", String(a));
  assert.equal(evaluatePolicy(p, req(ALICE, 1e3), [], NOW).status, "rejected");
  assert.equal(evaluatePolicy(p, req(ALICE, 0.123456), [], NOW).status, "approved");
});
check("splitting ten 0.49 across fresh recipients trips approval after auto cap", () => {
  const p = { ...DEFAULT_POLICY, allowAnyRecipient: true };
  let ledger = []; let statuses = [];
  for (let i=0;i<10;i++){ const r=reservePayment(p, req("pay-"+i, 0.49), ledger, NOW, ids); statuses.push(r.decision.status); ledger=r.ledger; if(r.reservationId) ledger=settleReservation(ledger, r.reservationId); }
  assert.deepEqual(statuses.slice(0,4), ["approved","approved","approved","approved"]);
  assert.equal(statuses[4], "needs-approval");
});
check("release only removes its own reservation, loop cannot refill settled", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE], requireApproval: false };
  const r = reservePayment(p, req(ALICE, 1), [], NOW, ids);
  const settled = settleReservation(r.ledger, r.reservationId);
  let l = settled;
  for (let i=0;i<5;i++) l = releaseReservation(l, "nonexistent-"+i);
  assert.equal(committedLast24h(l, NOW), 1);
});

check("address case variants share per-recipient cap and allowlist", () => {
  const p = { ...DEFAULT_POLICY, whitelist: ["0xAbC"], perRecipientDailyLimitUsdt: 0.6, perTxLimitUsdt: 5 };
  const r1 = reservePayment(p, req(" 0xabc ", 0.5), [], NOW, ids);
  assert.equal(r1.decision.status, "needs-approval");
  assert.equal(reservePayment(p, req("0xABC", 0.5), r1.ledger, NOW, ids).decision.status, "rejected");
});

check("float sums exact in micro: 0.1+0.2 hits 0.3 cap cleanly", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE], dailyLimitUsdt: 0.3, perRecipientDailyLimitUsdt: 5, perTxLimitUsdt: 5, requireApproval: false };
  let l=[]; for (const a of [0.1,0.2]){ const r=reservePayment(p, req(ALICE,a), l, NOW, ids); assert.equal(r.decision.status,"approved"); l=settleReservation(r.ledger, r.reservationId); }
  assert.equal(committedLast24h(l, NOW), 0.3);
  assert.equal(evaluatePolicy(p, req(ALICE,0.000001), l, NOW).status, "rejected");
});
check("approval single-use: replay and expired consume fail", () => {
  const p = { ...DEFAULT_POLICY, whitelist: [ALICE] };
  const r = reservePayment(p, req(ALICE,0.5), [], NOW, ids);
  const once = consumeReservation(r.ledger, r.reservationId, NOW);
  assert.ok(once);
  assert.equal(consumeReservation(once, r.reservationId, NOW), null);
  assert.equal(consumeReservation(r.ledger, r.reservationId, NOW + 11*60*1000), null);
});
check("pending approvals capped at 3, cannot queue fifty", () => {
  const p = { ...DEFAULT_POLICY, allowAnyRecipient: true, dailyLimitUsdt: 100, perRecipientDailyLimitUsdt: 100, perTxLimitUsdt: 5 };
  let l=[]; const st=[];
  for(let i=0;i<5;i++){ const r=reservePayment(p, req("pay-"+i,0.5), l, NOW, ids); st.push(r.decision.status); l=r.ledger; }
  assert.deepEqual(st, ["needs-approval","needs-approval","needs-approval","rejected","rejected"]);
});
console.log(`\n${passed} policy tests passed`);
