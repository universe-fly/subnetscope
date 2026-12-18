import { collectSn19 } from "./collectors/sn19.ts";
import { collectSn4 } from "./collectors/sn4.ts";
import { collectSn13 } from "./collectors/sn13.ts";
import { collectSn75, archiveSnapshot } from "./collectors/sn75.ts";
import { buildScorecard } from "./scorecard.ts";
import { synthesize } from "./synthesis.ts";
import { subnetByNetuid } from "./subnets.ts";
import { buildComparison } from "./snapshot.ts";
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
  const collectors = { sn19, sn4, sn13, sn75 };
  const { dimensions, overall } = buildScorecard(collectors);
  const partial: Omit<Report, "synthesis"> = {
    netuid,
    subnetName: subnetByNetuid(netuid)?.name ?? null,
    generatedAt: new Date().toISOString(),
    collectors,
    scorecard: dimensions,
    overallScore: overall,
  };
  const report: Report = { ...partial, synthesis: await synthesize(partial) };
  // Compare before archiving so a snapshot never compares against itself.
  report.snapshotComparison = await buildComparison(report);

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
              label: "Report snapshot (Hippius S3)",
              value: archived.etag ? `uploaded, ETag ${archived.etag}` : "uploaded",
              source: "SN75 Hippius S3 SigV4 PUT",
              url: archived.url,
            }
          : {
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
