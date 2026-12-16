import type { CollectorResult, Sn19Data } from "../types.ts";

// SN19 Blockmachine — keyless decentralized RPC (free tier, no signup).
// Docs: https://blockmachine.io/public-rpc-endpoints
const RPC_URL = process.env.SN19_RPC_URL ?? "https://rpc.blockmachine.io";

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

export async function collectSn19(netuid: number): Promise<CollectorResult<Sn19Data>> {
  const started = Date.now();
  const base = { subnet: "SN19 Blockmachine", fetchedAt: new Date().toISOString() };
  try {
    const health = await rpc<{ peers: number; isSyncing: boolean }>("system_health", []);
    const [blockHex, subnetInfo] = await Promise.all([
      rpc<string>("eth_blockNumber", []).catch(() => null),
      // Returns SCALE-encoded subnet info bytes; presence proves the netuid exists on-chain.
      rpc<number[] | null>("subnetInfo_getSubnetInfo", [netuid]).catch(() => null),
    ]);
    const data: Sn19Data = {
      peers: health.peers,
      isSyncing: health.isSyncing,
      evmBlockNumber: blockHex ? parseInt(blockHex, 16) : null,
      subnetInfoBytes: Array.isArray(subnetInfo) ? subnetInfo.length : null,
    };
    return {
      ...base,
      status: "ok",
      latencyMs: Date.now() - started,
      data,
      evidence: [
        { label: "RPC peers", value: String(data.peers), source: "SN19 system_health", url: "https://blockmachine.io/public-rpc-endpoints" },
        { label: "Node syncing", value: String(data.isSyncing), source: "SN19 system_health", url: "https://blockmachine.io/public-rpc-endpoints" },
        ...(data.evmBlockNumber !== null
          ? [{ label: "EVM block height", value: String(data.evmBlockNumber), source: "SN19 eth_blockNumber", url: "https://blockmachine.io/public-rpc-endpoints" }]
          : []),
        ...(data.subnetInfoBytes !== null
          ? [{ label: `Subnet ${netuid} on-chain record`, value: `${data.subnetInfoBytes} bytes (SCALE)`, source: "SN19 subnetInfo_getSubnetInfo", url: "https://blockmachine.io/public-rpc-endpoints" }]
          : []),
      ],
    };
  } catch (err) {
    return {
      ...base,
      status: "error",
      latencyMs: Date.now() - started,
      reason: `SN19 RPC unreachable: ${(err as Error).message}`,
      hint: "No key needed — check network access or set SN19_RPC_URL to another Blockmachine endpoint, then reload.",
      evidence: [],
    };
  }
}
