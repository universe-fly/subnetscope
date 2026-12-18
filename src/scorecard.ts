import type { Report, ScoreDimension } from "./types.ts";

type Collectors = Report["collectors"];

/** Transparent, evidence-based scoring. Dimensions with missing inputs
 *  score null and are excluded from the overall average — never faked. */
export function buildScorecard(c: Collectors): { dimensions: ScoreDimension[]; overall: number | null } {
  const dimensions: ScoreDimension[] = [];

  if (c.sn19.status === "ok" && c.sn19.data) {
    const d = c.sn19.data;
    let score = 50;
    if (d.peers >= 50) score += 30; else if (d.peers >= 20) score += 15;
    if (!d.isSyncing) score += 10;
    if (d.subnetInfoBytes) score += 10;
    dimensions.push({
      name: "Chain health (SN19)",
      score: Math.min(100, score),
      note: `${d.peers} RPC peers, syncing=${d.isSyncing}, subnet record ${d.subnetInfoBytes ? "present on-chain" : "not returned"}`,
    });
  } else {
    dimensions.push({ name: "Chain health (SN19)", score: null, note: c.sn19.reason ?? "no data" });
  }

  if (c.sn4.status === "ok" && c.sn4.data) {
    const d = c.sn4.data;
    const ratio = d.totalSkus ? d.availableSkus / d.totalSkus : 0;
    dimensions.push({
      name: "Compute market context (SN4)",
      score: Math.round(40 + ratio * 60),
      note: `${d.availableSkus}/${d.totalSkus} GPU SKUs available; cheapest ${d.cheapestAvailable ? `$${d.cheapestAvailable.costPerHour}/hr` : "n/a"}`,
    });
  } else {
    dimensions.push({ name: "Compute market context (SN4)", score: null, note: c.sn4.reason ?? "no data" });
  }

  if (c.sn13.status === "ok" && c.sn13.data && c.sn13.fallback?.scoreExcluded) {
    dimensions.push({
      name: "Discussion heat (SN13)",
      score: null,
      note: `cached snapshot ${c.sn13.fallback.snapshotAt} shown below, excluded from scoring: ${c.sn13.fallback.scoreExcluded}`,
    });
  } else if (c.sn13.status === "ok" && c.sn13.data) {
    dimensions.push({
      name: "Discussion heat (SN13)",
      score: Math.min(100, c.sn13.data.postCount * 5),
      note: c.sn13.fallback
        ? `${c.sn13.data.postCount} recent posts (cached snapshot ${c.sn13.fallback.snapshotAt}; live SN13 timed out)`
        : `${c.sn13.data.postCount} recent posts returned`,
    });
  } else {
    dimensions.push({ name: "Discussion heat (SN13)", score: null, note: c.sn13.reason ?? "no data" });
  }

  const scored = dimensions.filter((d) => d.score !== null);
  const overall = scored.length
    ? Math.round(scored.reduce((sum, d) => sum + (d.score as number), 0) / scored.length)
    : null;
  return { dimensions, overall };
}
