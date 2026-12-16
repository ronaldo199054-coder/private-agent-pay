// Central configuration. AnomaPay backend endpoints stay empty until Heliax
// issues credentials; the UI reads this and labels the payment step honestly.

export const BSC_TESTNET = {
  chainId: 97,
  name: "BNB Smart Chain Testnet",
  rpcUrl: "https://bsc-testnet-rpc.publicnode.com",
  explorer: "https://testnet.bscscan.com",
} as const;

export const IP_ECHO_URL = "https://api.ipify.org";

export interface AnomaPayConfig {
  backendUrl: string;
  indexerUrl: string;
  envioUrl: string;
  /** True only when every endpoint is configured. */
  configured: boolean;
}

export function loadAnomaPayConfig(): AnomaPayConfig {
  const env = import.meta.env as Record<string, string | undefined>;
  const backendUrl = env.VITE_ANOMAPAY_BACKEND_URL ?? "";
  const indexerUrl = env.VITE_ANOMAPAY_INDEXER_URL ?? "";
  const envioUrl = env.VITE_ANOMAPAY_ENVIO_URL ?? "";
  return {
    backendUrl,
    indexerUrl,
    envioUrl,
    configured: Boolean(backendUrl && indexerUrl && envioUrl),
  };
}
