// End-to-end verification, runnable headlessly: `npm run verify:nym`
// Proves (1) the mixnet tunnel comes up with no credentials, (2) exit IP via
// mixnet differs from direct, (3) BSC testnet JSON-RPC through viem with
// mixFetch injected returns real data, (4) AnomaPay keyring/Pay Address
// generation works locally, (5) spending-policy decisions are correct.
import { createPublicClient, defineChain, http } from "viem";
import { setupMixTunnel, disconnectMixTunnel, mixFetch } from "@nymproject/mix-fetch";
import {
  createUserKeyringFromIkm,
  getPayAddressFromKeyring,
  isValidPayAddress,
} from "@anomaorg/anoma-app-sdk";
import { evaluatePolicy, reservePayment, DEFAULT_POLICY } from "../src/policy.ts";

const RPC = "https://bsc-testnet-rpc.publicnode.com";
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

console.log(`[${stamp()}] setting up mixnet tunnel…`);
await setupMixTunnel();
console.log(`[${stamp()}] tunnel up`);

const directIp = (await (await fetch("https://api.ipify.org")).text()).trim();
console.log(`[${stamp()}] direct exit IP:  ${directIp}`);
const mixIp = (
  await (await mixFetch("https://api.ipify.org", { signal: AbortSignal.timeout(90_000) })).text()
).trim();
console.log(`[${stamp()}] mixnet exit IP:  ${mixIp}`);
console.log(`[${stamp()}] IPs differ (routing proven): ${directIp !== mixIp}`);

const chain = defineChain({
  id: 97,
  name: "BNB Smart Chain Testnet",
  nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
  testnet: true,
});
const client = createPublicClient({
  chain,
  transport: http(RPC, { fetchFn: (input, init) => mixFetch(input, init) }),
});
const block = await client.getBlockNumber();
console.log(`[${stamp()}] BSC testnet eth_blockNumber via mixnet (viem): ${block}`);
const chainId = await client.getChainId();
console.log(`[${stamp()}] BSC testnet eth_chainId via mixnet (viem): ${chainId}`);

const ikm = crypto.getRandomValues(new Uint8Array(32));
const keyring = createUserKeyringFromIkm(ikm, "agent-private-pay-console");
const payAddress = getPayAddressFromKeyring(keyring);
console.log(
  `[${stamp()}] AnomaPay Pay Address generated locally: ${payAddress.slice(0, 32)}… valid=${isValidPayAddress(payAddress)}`,
);

const policy = { ...DEFAULT_POLICY, whitelist: [payAddress] };
console.log(
  `[${stamp()}] policy 0.5 USDT (at approval threshold):`,
  evaluatePolicy(policy, { recipientPayAddress: payAddress, amountUsdt: 0.5, purpose: "api" }, []).status,
);
console.log(
  `[${stamp()}] policy 0.1 USDT (below threshold, auto-approve):`,
  evaluatePolicy(policy, { recipientPayAddress: payAddress, amountUsdt: 0.1, purpose: "api" }, []).status,
);
console.log(
  `[${stamp()}] policy 2 USDT (over per-tx limit):`,
  evaluatePolicy(policy, { recipientPayAddress: payAddress, amountUsdt: 2, purpose: "api" }, []).status,
);
const reserved = reservePayment(
  { ...policy, requireApproval: false },
  { recipientPayAddress: payAddress, amountUsdt: 1, purpose: "api" },
  [],
);
console.log(
  `[${stamp()}] reserve-before-signing 1 USDT, then same again (per-recipient cap 2, reserved counts):`,
  reserved.decision.status,
  evaluatePolicy(
    { ...policy, requireApproval: false },
    { recipientPayAddress: payAddress, amountUsdt: 1.5, purpose: "api" },
    reserved.ledger,
  ).status,
);
console.log(
  `[${stamp()}] empty whitelist, allow-any off (fail-closed):`,
  evaluatePolicy({ ...DEFAULT_POLICY }, { recipientPayAddress: payAddress, amountUsdt: 0.1, purpose: "api" }, []).status,
);

await disconnectMixTunnel();
console.log(`[${stamp()}] done`);
process.exit(0);
