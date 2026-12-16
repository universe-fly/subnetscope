// Regenerate data/subnets.json — the name <-> netuid index used by search.
//
// Source: on-chain subnet identities via the SN19 Blockmachine keyless RPC
// (subnetInfo_getSubnetInfo_v2). No API key, no cost. Safe to re-run any
// time; the snapshot records its provenance and fetch date.
//
// Usage: npm run refresh-subnets [-- --max=255]
import { mkdir, writeFile } from "node:fs/promises";
import { extractIdentity, type SubnetEntry } from "../src/subnets.ts";

const RPC_URL = process.env.SN19_RPC_URL ?? "https://rpc.blockmachine.io";
const maxArg = process.argv.find((a) => a.startsWith("--max="));
const MAX_NETUID = maxArg ? Number(maxArg.slice("--max=".length)) : 255;
const CONCURRENCY = 8;
// Stop early once we are clearly past the registered range.
const EMPTY_RUN_LIMIT = 64;

async function rpcSubnetInfo(netuid: number): Promise<number[] | null> {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "subnetInfo_getSubnetInfo_v2", params: [netuid] }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { result?: number[] | null; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result ?? null;
}

const found: SubnetEntry[] = [];
let registeredWithoutIdentity = 0;
let emptyRun = 0;
let scanned = 0;

for (let base = 0; base <= MAX_NETUID && emptyRun < EMPTY_RUN_LIMIT; base += CONCURRENCY) {
  const batch = Array.from({ length: CONCURRENCY }, (_, i) => base + i).filter((n) => n <= MAX_NETUID);
  const results = await Promise.all(
    batch.map(async (netuid) => {
      try {
        return { netuid, bytes: await rpcSubnetInfo(netuid) };
      } catch (err) {
        console.warn(`netuid ${netuid}: ${(err as Error).message} (skipped)`);
        return { netuid, bytes: null };
      }
    }),
  );
  for (const { netuid, bytes } of results) {
    scanned++;
    if (!bytes || bytes.length < 10) {
      emptyRun++;
      continue;
    }
    emptyRun = 0;
    const identity = extractIdentity(bytes);
    if (!identity) {
      registeredWithoutIdentity++;
      continue;
    }
    const [name, github, , url, , description] = identity;
    found.push({
      netuid,
      name: name.trim(),
      ...(github ? { github } : {}),
      ...(url ? { url } : {}),
      ...(description ? { description: description.slice(0, 280) } : {}),
    });
  }
}

found.sort((a, b) => a.netuid - b.netuid);
const snapshot = {
  meta: {
    source: "SN19 Blockmachine keyless RPC (rpc.blockmachine.io)",
    method: "subnetInfo_getSubnetInfo_v2 on-chain identity, scanned netuid 0..255",
    fetchedAt: new Date().toISOString(),
    count: found.length,
  },
  subnets: found,
};
const out = new URL("../data/subnets.json", import.meta.url);
await mkdir(new URL("../data/", import.meta.url), { recursive: true });
await writeFile(out, JSON.stringify(snapshot, null, 2) + "\n");
console.log(
  `data/subnets.json: ${found.length} named subnets (scanned ${scanned} netuids, ` +
    `${registeredWithoutIdentity} registered without an on-chain identity) ` +
    `from ${snapshot.meta.source} at ${snapshot.meta.fetchedAt}`,
);
