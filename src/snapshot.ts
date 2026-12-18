import { readdir, readFile } from "node:fs/promises";
import { listSnapshotKeys, getSnapshotJson } from "./collectors/sn75.ts";
import { filterRelevantPosts } from "./collectors/sn13.ts";
import type { CollectorResult, Report, Sn13Data, SnapshotComparison, SnapshotMetric } from "./types.ts";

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
    // When SN13 itself is served from the cached snapshot, comparing it
    // against that same snapshot would fake a "no change" delta — n/a.
    metric(
      "Discussion posts returned (SN13)",
      current.collectors.sn13.fallback ? null : num(current.collectors.sn13.data?.postCount),
      num(pc?.sn13?.data?.postCount),
    ),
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

/** SN13 timeout fallback: the most recent archived snapshot (Hippius S3
 *  first, local fallback) that actually contains SN13 discussion data.
 *  Scans a few snapshots back because the newest one may itself have
 *  been archived during an SN13 outage. Returns null when no snapshot
 *  has usable SN13 data — the dimension then stays honestly unscored. */
export interface Sn13Fallback {
  collector: CollectorResult<Sn13Data>;
  snapshotKey: string;
  source: "hippius-s3" | "local";
  /** When the cached SN13 data was originally fetched (ISO). */
  snapshotAt: string;
}

function sn13FromSnapshot(
  snapshot: SnapshotLike,
  netuid: number,
): { data: Sn13Data; archivedPostCount: number; refiltered: boolean } | null {
  const sn13 = snapshot.collectors?.sn13;
  if (!sn13 || sn13.status !== "ok" || !sn13.data || typeof sn13.data.postCount !== "number") return null;
  // Re-run today's relevance filter over archived sample posts: snapshots
  // archived before the filter existed contain trade-alert bots that
  // must not resurface through the fallback path.
  const raw = (sn13.data.samplePosts ?? []).map((p) => {
    const sep = p.title.indexOf(": ");
    return sep > 0
      ? { username: p.title.slice(0, sep), text: p.title.slice(sep + 2), url: p.url }
      : { username: "", text: p.title, url: p.url };
  });
  const kept = filterRelevantPosts(raw, netuid);
  const samplePosts = kept.map((p) => ({
    title: `${p.username ? `${p.username}: ` : ""}${p.text}`,
    url: p.url,
  }));
  // Snapshots archived before the relevance filter existed counted
  // trade-alert bots in postCount. When re-filtering removes sample
  // posts, the archived count is not trustworthy: fall back to the
  // filtered sample count as a labeled lower bound instead of scoring
  // bot volume as discussion heat. Modern snapshots pass the filter
  // unchanged and keep their archived count.
  const refiltered = kept.length < raw.length;
  return {
    data: { postCount: refiltered ? kept.length : sn13.data.postCount, samplePosts },
    archivedPostCount: sn13.data.postCount,
    refiltered,
  };
}

const FALLBACK_SCAN = 5;

export async function loadSn13Fallback(netuid: number, liveError: string): Promise<Sn13Fallback | null> {
  const build = (
    snapshot: SnapshotLike,
    key: string,
    source: "hippius-s3" | "local",
  ): Sn13Fallback | null => {
    const extracted = sn13FromSnapshot(snapshot, netuid);
    if (!extracted) return null;
    const { data, archivedPostCount, refiltered } = extracted;
    const snapshotAt = snapshot.collectors?.sn13?.fetchedAt ?? snapshot.generatedAt ?? "";
    return {
      snapshotKey: key,
      source,
      snapshotAt,
      collector: {
        subnet: "SN13 Data Universe",
        status: "ok",
        fetchedAt: snapshotAt,
        data,
        fallback: {
          kind: "cached-snapshot",
          snapshotAt,
          snapshotKey: key,
          source,
          liveError,
          ...(refiltered
            ? {
                scoreExcluded:
                  "cached snapshot predates the SN13 relevance filter, so its post count included trade-alert bots; shown for context, excluded from scoring",
              }
            : {}),
        },
        evidence: [
          {
            label: "Data freshness",
            value: `fallback from cached snapshot ${snapshotAt} (${source === "hippius-s3" ? "Hippius S3" : "local"} archive) — live SN13 timed out, this is not live data`,
            source: "SN75 Hippius snapshot archive",
            url: "https://docs.hippius.com",
          },
          {
            label: "Relevant discussion posts (X, last 7d, as archived)",
            value: refiltered
              ? `≥${data.postCount} relevant posts (cached snapshot re-filtered with current relevance rules; archived count was ${archivedPostCount} including trade-alert bots)`
              : `${data.postCount} posts in the cached snapshot`,
            source: "SN13 OnDemandData (gRPC), cached",
            url: "https://datauniverse.macrocosmos.ai/docs/api/getting-started",
          },
        ],
      },
    };
  };

  try {
    const keys = (await listSnapshotKeys(`subnet-${netuid}-`)).sort().reverse().slice(0, FALLBACK_SCAN);
    for (const key of keys) {
      const snapshot = (await getSnapshotJson(key).catch(() => null)) as SnapshotLike | null;
      if (snapshot?.netuid !== netuid) continue;
      const hit = build(snapshot, key, "hippius-s3");
      if (hit) return hit;
    }
  } catch {
    // S3 unavailable — try local snapshots below.
  }
  try {
    const dir = new URL("../data/snapshots/", import.meta.url);
    const names = (await readdir(dir))
      .filter((n) => n.startsWith(`subnet-${netuid}-`) && n.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, FALLBACK_SCAN);
    for (const name of names) {
      const snapshot = JSON.parse(await readFile(new URL(name, dir), "utf8")) as SnapshotLike;
      if (snapshot.netuid !== netuid) continue;
      const hit = build(snapshot, `data/snapshots/${name}`, "local");
      if (hit) return hit;
    }
  } catch {
    // no local snapshots either
  }
  return null;
}
