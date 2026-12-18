import { collectSn19 } from "./collectors/sn19.ts";
import { collectSn4 } from "./collectors/sn4.ts";
import { collectSn13 } from "./collectors/sn13.ts";
import { collectSn75, archiveSnapshot } from "./collectors/sn75.ts";
import { buildScorecard } from "./scorecard.ts";
import { synthesize } from "./synthesis.ts";
import { subnetByNetuid } from "./subnets.ts";
import { buildComparison, loadSn13Fallback } from "./snapshot.ts";
import { assignEvidenceIds, verifyCitations } from "./citations.ts";
import type { Report } from "./types.ts";

const cache = new Map<number, { at: number; report: Report }>();
const TTL_MS = Number(process.env.CACHE_TTL_SECONDS ?? 600) * 1000;

export async function buildReport(netuid: number, opts: { archive?: boolean } = {}): Promise<Report> {
  const hit = cache.get(netuid);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.report;

  const [sn19, sn4, sn13, sn75] = await Promise.all([
    collectSn19(netuid),
    collectSn4(),
    collectSn13(netuid),
    collectSn75(),
  ]);
  // SN13 gRPC timeouts are an upstream flake, not missing data: serve
  // the most recent archived SN13 section, clearly labeled as a cached
  // fallback with its original timestamp — never as live data. Only
  // timeouts fall back; other errors (bad key, no credit) stay errors,
  // and with no usable snapshot the dimension stays unscored.
  let sn13Result = sn13;
  if (sn13.status === "error" && /timeout/i.test(sn13.reason ?? "")) {
    const fallback = await loadSn13Fallback(netuid, sn13.reason ?? "SN13 timeout").catch(() => null);
    if (fallback) sn13Result = fallback.collector;
  }
  const collectors = { sn19, sn4, sn13: sn13Result, sn75 };
  const nextEvidenceId = assignEvidenceIds(collectors);
  const { dimensions, overall } = buildScorecard(collectors);
  const partial: Omit<Report, "synthesis"> = {
    netuid,
    subnetName: subnetByNetuid(netuid)?.name ?? null,
    generatedAt: new Date().toISOString(),
    collectors,
    scorecard: dimensions,
    overallScore: overall,
  };
  // Synthesis and snapshot comparison are independent; run them in
  // parallel so neither adds its full latency to the report. Compare
  // before archiving so a snapshot never compares against itself.
  const [synthesis, comparison] = await Promise.all([
    synthesize(partial),
    buildComparison({ ...partial, synthesis: undefined as never }).catch(() => undefined),
  ]);
  synthesis.citationCheck = verifyCitations(synthesis.text, collectors);
  const report: Report = { ...partial, synthesis };
  report.snapshotComparison = comparison;

  if (opts.archive) {
    try {
      const archived = await archiveSnapshot(netuid, report);
      const sn75 = report.collectors.sn75;
      if (sn75.data) {
        sn75.data.archiveMode = archived.mode;
        sn75.data.snapshotPath = archived.path;
        sn75.data.snapshotUrl = archived.url;
        sn75.data.snapshotEtag = archived.etag;
        sn75.data.archiveReason = archived.reason;
      }
      sn75.evidence.push(
        archived.mode === "s3"
          ? {
              id: `E${nextEvidenceId}`,
              label: "Report snapshot (Hippius S3)",
              value: archived.etag ? `uploaded, ETag ${archived.etag}` : "uploaded",
              source: "SN75 Hippius S3 SigV4 PUT",
              url: archived.url,
            }
          : {
              id: `E${nextEvidenceId}`,
              label: "Report snapshot (local fallback)",
              value: archived.path,
              source: archived.reason ?? "SN75 local archival",
            },
      );
    } catch {
      // archival failure never blocks the report
    }
  }
  cache.set(netuid, { at: Date.now(), report });
  return report;
}
