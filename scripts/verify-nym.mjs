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
import { evaluatePolicy, DEFAULT_POLICY } from "../src/policy.ts";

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

const policy = { ...DEFAULT_POLICY };
console.log(
  `[${stamp()}] policy 0.5 USDT (approval on):`,
  evaluatePolicy(policy, { recipientPayAddress: payAddress, amountUsdt: 0.5, purpose: "api" }, 0).status,
);
console.log(
  `[${stamp()}] policy 2 USDT (over per-tx limit):`,
  evaluatePolicy(policy, { recipientPayAddress: payAddress, amountUsdt: 2, purpose: "api" }, 0).status,
);
console.log(
  `[${stamp()}] policy 0.5 USDT, 4.8 already spent (over daily):`,
  evaluatePolicy(policy, { recipientPayAddress: payAddress, amountUsdt: 0.5, purpose: "api" }, 4.8).status,
);

await disconnectMixTunnel();
console.log(`[${stamp()}] done`);
process.exit(0);
