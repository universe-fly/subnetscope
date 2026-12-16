import type { CollectorResult, Sn4Data, Sn4Sku } from "../types.ts";

// SN4 Targon — public GPU inventory/pricing API (no login for reads).
// Docs: https://docs.targon.com/api/inventory
const INVENTORY_URL = "https://api.targon.com/tha/v3/inventory?type=vm&gpu=true";

interface RawSku {
  name: string;
  display_name: string;
  cost_per_hour: number;
  available: number;
  spec?: { gpu_model?: string; gpu_count?: number };
}

export async function collectSn4(): Promise<CollectorResult<Sn4Data>> {
  const started = Date.now();
  const base = { subnet: "SN4 Targon", fetchedAt: new Date().toISOString() };
  try {
    const res = await fetch(INVENTORY_URL, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = (await res.json()) as RawSku[];
    const skus: Sn4Sku[] = raw.map((s) => ({
      name: s.name,
      displayName: s.display_name,
      gpuModel: s.spec?.gpu_model ?? "unknown",
      gpuCount: s.spec?.gpu_count ?? 0,
      costPerHour: s.cost_per_hour,
      available: s.available,
    }));
    const available = skus.filter((s) => s.available > 0).sort((a, b) => a.costPerHour - b.costPerHour);
    const costs = skus.map((s) => s.costPerHour).sort((a, b) => a - b);
    const data: Sn4Data = {
      totalSkus: skus.length,
      availableSkus: available.length,
      cheapestAvailable: available[0] ?? null,
      flagship: available.slice(-3).reverse(),
      medianCostPerHour: costs.length ? costs[Math.floor(costs.length / 2)] : null,
    };
    return {
      ...base,
      status: "ok",
      latencyMs: Date.now() - started,
      data,
      evidence: [
        { label: "GPU VM SKUs listed", value: String(data.totalSkus), source: "SN4 inventory API", url: "https://docs.targon.com/api/inventory" },
        { label: "SKUs with availability", value: String(data.availableSkus), source: "SN4 inventory API", url: "https://docs.targon.com/api/inventory" },
        ...(data.cheapestAvailable
          ? [{
              label: "Cheapest available GPU VM",
              value: `${data.cheapestAvailable.displayName} — $${data.cheapestAvailable.costPerHour}/hr (${data.cheapestAvailable.available} available)`,
              source: "SN4 inventory API", url: "https://docs.targon.com/api/inventory",
            }]
          : []),
        ...(data.medianCostPerHour !== null
          ? [{ label: "Median GPU VM price", value: `$${data.medianCostPerHour}/hr`, source: "SN4 inventory API", url: "https://docs.targon.com/api/inventory" }]
          : []),
      ],
    };
  } catch (err) {
    return {
      ...base,
      status: "error",
      latencyMs: Date.now() - started,
      reason: `SN4 inventory API unreachable: ${(err as Error).message}`,
      hint: "Public API, no key needed — usually transient; reload in a minute.",
      evidence: [],
    };
  }
}
