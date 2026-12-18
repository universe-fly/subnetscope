import { readdir, readFile } from "node:fs/promises";
import { listSnapshotKeys, getSnapshotJson } from "./collectors/sn75.ts";
import type { Report, SnapshotComparison, SnapshotMetric } from "./types.ts";

/** Snapshot comparison: current report vs the most recent archived snapshot
 *  for the same netuid (Hippius S3 first, local data/snapshots/ fallback).
 *  Metrics are taken only from fields actually present in both reports;
 *  anything missing on either side is shown as n/a, never estimated. */

type SnapshotLike = Partial<Report> & { generatedAt?: string };

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function metric(label: string, current: number | null, previous: number | null, unit = ""): SnapshotMetric {
  return {
    label,
    current,
    previous,
    delta: current !== null && previous !== null ? Math.round((current - previous) * 100) / 100 : null,
    unit,
  };
}

export function compareReports(current: Report, previous: SnapshotLike): SnapshotMetric[] {
  const pc = previous.collectors;
  const metrics: SnapshotMetric[] = [
    metric("Overall score", num(current.overallScore), num(previous.overallScore), "/100"),
  ];
  for (const dim of current.scorecard) {
    const prev = previous.scorecard?.find((d) => d.name === dim.name);
    metrics.push(metric(dim.name, num(dim.score), num(prev?.score), "/100"));
  }
  metrics.push(
    metric("RPC peers (SN19)", num(current.collectors.sn19.data?.peers), num(pc?.sn19?.data?.peers)),
    metric("EVM block height (SN19)", num(current.collectors.sn19.data?.evmBlockNumber), num(pc?.sn19?.data?.evmBlockNumber)),
    metric("GPU SKUs available (SN4)", num(current.collectors.sn4.data?.availableSkus), num(pc?.sn4?.data?.availableSkus)),
    metric("GPU SKUs listed (SN4)", num(current.collectors.sn4.data?.totalSkus), num(pc?.sn4?.data?.totalSkus)),
    metric(
      "Cheapest GPU VM (SN4)",
      num(current.collectors.sn4.data?.cheapestAvailable?.costPerHour),
      num(pc?.sn4?.data?.cheapestAvailable?.costPerHour),
      "$/hr",
    ),
    metric(
      "Cheapest GPU units available (SN4)",
      num(current.collectors.sn4.data?.cheapestAvailable?.available),
      num(pc?.sn4?.data?.cheapestAvailable?.available),
    ),
    metric("Median GPU VM price (SN4)", num(current.collectors.sn4.data?.medianCostPerHour), num(pc?.sn4?.data?.medianCostPerHour), "$/hr"),
    metric("Discussion posts returned (SN13)", num(current.collectors.sn13.data?.postCount), num(pc?.sn13?.data?.postCount)),
  );
  return metrics;
}

async function loadFromS3(netuid: number): Promise<{ snapshot: SnapshotLike; key: string } | null> {
  const keys = await listSnapshotKeys(`subnet-${netuid}-`);
  if (!keys.length) return null;
  const key = keys.sort().at(-1) as string;
  const snapshot = (await getSnapshotJson(key)) as SnapshotLike;
  return snapshot && snapshot.netuid === netuid ? { snapshot, key } : null;
}

async function loadFromLocal(netuid: number): Promise<{ snapshot: SnapshotLike; key: string } | null> {
  const dir = new URL("../data/snapshots/", import.meta.url);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const matches = names.filter((n) => n.startsWith(`subnet-${netuid}-`) && n.endsWith(".json")).sort();
  const name = matches.at(-1);
  if (!name) return null;
  const snapshot = JSON.parse(await readFile(new URL(name, dir), "utf8")) as SnapshotLike;
  return snapshot.netuid === netuid ? { snapshot, key: `data/snapshots/${name}` } : null;
}

export async function buildComparison(current: Report): Promise<SnapshotComparison> {
  try {
    const fromS3 = await loadFromS3(current.netuid).catch(() => null);
    const loaded = fromS3 ?? (await loadFromLocal(current.netuid).catch(() => null));
    if (!loaded) {
      return {
        status: "none",
        note: "No archived snapshot for this subnet yet — archive one with &archive=1 and the next report will show what changed.",
        metrics: [],
      };
    }
    return {
      status: "ok",
      source: fromS3 ? "hippius-s3" : "local",
      snapshotKey: loaded.key,
      previousAt: loaded.snapshot.generatedAt,
      note: `Compared with the previous archived snapshot (${fromS3 ? "Hippius S3" : "local data/snapshots/"}).`,
      metrics: compareReports(current, loaded.snapshot),
    };
  } catch (err) {
    return { status: "none", note: `Snapshot comparison unavailable: ${(err as Error).message}`, metrics: [] };
  }
}
