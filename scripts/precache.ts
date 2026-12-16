// Precache demo reports for a curated set of popular subnets.
//
// Generates each report through the normal pipeline (all collectors,
// scorecard, synthesis) and archives a JSON snapshot under
// data/snapshots/ via the SN75 archival path, so a demo can show real
// reports instantly and diff them over time. Sequential on purpose:
// one SN13 query per subnet (limit 10 records, ~$0.0015 worst case),
// failures never abort the run, and re-running is safe (new timestamped
// snapshots; the in-process report cache only dedupes within a run).
//
// Usage:
//   npm run precache                 # default demo set
//   npm run precache -- 19 64 chutes # netuids or names
import { buildReport } from "../src/report.ts";
import { resolveQuery, subnetByNetuid } from "../src/subnets.ts";

// Curated demo set: the five integration subnets plus well-known others.
const DEFAULT_NETUIDS = [1, 4, 8, 13, 19, 64, 75, 12];

const args = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const targets: number[] = [];
if (args.length === 0) {
  targets.push(...DEFAULT_NETUIDS);
} else {
  for (const arg of args) {
    const resolved = resolveQuery(arg);
    if (resolved.kind === "netuid") targets.push(resolved.netuid);
    else console.warn(`skip "${arg}": ${resolved.kind === "ambiguous" ? "ambiguous, matches " + resolved.matches.map((m) => `SN${m.entry.netuid} ${m.entry.name}`).join(", ") : "no subnet found"}`);
  }
}

let ok = 0;
let failed = 0;
for (const netuid of targets) {
  const name = subnetByNetuid(netuid)?.name ?? "unknown";
  const started = Date.now();
  try {
    const report = await buildReport(netuid, { archive: true });
    const statuses = Object.values(report.collectors)
      .map((c) => `${c.subnet.split(" ")[0]}:${c.status}`)
      .join(" ");
    const snapshot = report.collectors.sn75.data?.snapshotPath ?? "(archival failed, report still generated)";
    console.log(
      `SN${netuid} ${name}: score ${report.overallScore ?? "n/a"}/100 · ${statuses} · ` +
        `synthesis ${report.synthesis.mode} · ${snapshot} · ${Date.now() - started} ms`,
    );
    ok++;
  } catch (err) {
    // One subnet failing must not lose the rest of the precache run.
    console.error(`SN${netuid} ${name}: FAILED — ${(err as Error).message}`);
    failed++;
  }
}
console.log(`precache done: ${ok}/${targets.length} reports archived, ${failed} failed`);
if (ok === 0 && targets.length > 0) process.exitCode = 1;
