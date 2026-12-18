import { createHash, createHmac } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { CollectorResult, Sn75Data } from "../types.ts";

// SN75 Hippius — decentralized storage. Public Hub API needs no account;
// report snapshots archive to the S3-compatible endpoint (OAuth free tier:
// 2 GiB) via a zero-dependency SigV4-signed PUT.
// Docs: https://docs.hippius.com
const HUB_URL = "https://hub.hippius.com/api/models?limit=1";

interface S3Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

function s3Config(): S3Config | null {
  const bucket = process.env.HIPPIUS_S3_BUCKET;
  const accessKeyId = process.env.HIPPIUS_S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.HIPPIUS_S3_SECRET_ACCESS_KEY;
  if (!bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    endpoint: (process.env.HIPPIUS_S3_ENDPOINT ?? "https://s3.hippius.com").replace(/\/+$/, ""),
    bucket,
    accessKeyId,
    secretAccessKey,
    region: process.env.HIPPIUS_S3_REGION ?? "us-east-1",
  };
}

export async function collectSn75(): Promise<CollectorResult<Sn75Data>> {
  const started = Date.now();
  const base = { subnet: "SN75 Hippius", fetchedAt: new Date().toISOString() };
  const cfg = s3Config();
  try {
    const res = await fetch(HUB_URL, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await res.json();
    return {
      ...base,
      status: "ok",
      latencyMs: Date.now() - started,
      data: { hubReachable: true, archiveMode: cfg ? "s3" : "local" },
      evidence: [
        { label: "Hippius Hub API", value: "reachable", source: "SN75 hub.hippius.com", url: "https://docs.hippius.com" },
        {
          label: "Snapshot archival",
          value: cfg ? `Hippius S3 bucket "${cfg.bucket}" (SigV4 PUT)` : "local snapshot (Hippius S3 credentials pending)",
          source: "SN75 configuration", url: "https://docs.hippius.com",
        },
      ],
    };
  } catch (err) {
    return { ...base, status: "error", latencyMs: Date.now() - started, reason: `SN75 Hub API unreachable: ${(err as Error).message}`, evidence: [] };
  }
}

export interface ArchiveResult {
  mode: "s3" | "local";
  /** Local path (mode=local) or object key (mode=s3). */
  path: string;
  /** Public/path-style object URL, mode=s3 only. */
  url?: string;
  etag?: string;
  /** Why S3 was not used, when mode=local despite intending to archive. */
  reason?: string;
}

const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();

/** AWS Signature Version 4 headers for a path-style S3 request. */
function sigV4Headers(cfg: S3Config, method: string, key: string, body: Buffer, contentType: string, query = ""): Record<string, string> {
  const url = new URL(`${cfg.endpoint}/${cfg.bucket}/${key}${query ? `?${query}` : ""}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${url.host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-content-sha256;x-amz-date";
  const canonicalQuery = [...url.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  const canonicalRequest = [method, url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), cfg.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    "Content-Type": contentType,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

async function putSnapshot(cfg: S3Config, key: string, body: Buffer): Promise<{ url: string; etag?: string }> {
  const url = `${cfg.endpoint}/${cfg.bucket}/${key}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "PUT",
      headers: sigV4Headers(cfg, "PUT", key, body, "application/json"),
      body,
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    // one retry: transient proxy/network stalls are common on this path,
    // and re-PUTting the same key is idempotent
    res = await fetch(url, {
      method: "PUT",
      headers: sigV4Headers(cfg, "PUT", key, body, "application/json"),
      body,
      signal: AbortSignal.timeout(60_000),
    });
  }
  if (!res.ok) {
    const detail = (await res.text()).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`Hippius S3 PUT HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  await res.text().catch(() => "");
  return { url, etag: res.headers.get("etag")?.replace(/^"|"$/g, "") ?? undefined };
}

/** Persist a report snapshot: Hippius S3 when configured, local disk as a
 *  labeled fallback (no credentials, or upload failure). */
export async function archiveSnapshot(netuid: number, payload: unknown): Promise<ArchiveResult> {
  const name = `subnet-${netuid}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  const body = Buffer.from(JSON.stringify(payload, null, 2));
  const cfg = s3Config();
  let reason: string | undefined;
  if (cfg) {
    try {
      const { url, etag } = await putSnapshot(cfg, name, body);
      return { mode: "s3", path: name, url, etag };
    } catch (err) {
      reason = `Hippius S3 upload failed, archived locally: ${(err as Error).message}`;
    }
  } else {
    reason = "Hippius S3 credentials not configured, archived locally";
  }
  const dir = new URL("../../data/snapshots/", import.meta.url);
  await mkdir(dir, { recursive: true });
  await writeFile(new URL(name, dir), body);
  return { mode: "local", path: `data/snapshots/${name}`, reason };
}

/** List snapshot object keys with a prefix (S3 ListObjectsV2). Returns []
 *  when S3 is not configured; throws on HTTP failure so callers can fall
 *  back to local snapshots. */
export async function listSnapshotKeys(prefix: string): Promise<string[]> {
  const cfg = s3Config();
  if (!cfg) return [];
  const query = `list-type=2&prefix=${encodeURIComponent(prefix)}`;
  const res = await fetch(`${cfg.endpoint}/${cfg.bucket}/?${query}`, {
    headers: sigV4Headers(cfg, "GET", "", Buffer.alloc(0), "application/json", query),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Hippius S3 list HTTP ${res.status}`);
  const xml = await res.text();
  return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
}

/** Fetch and parse one archived snapshot JSON object from Hippius S3. */
export async function getSnapshotJson(key: string): Promise<unknown> {
  const cfg = s3Config();
  if (!cfg) throw new Error("Hippius S3 not configured");
  const res = await fetch(`${cfg.endpoint}/${cfg.bucket}/${key}`, {
    headers: sigV4Headers(cfg, "GET", key, Buffer.alloc(0), "application/json"),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Hippius S3 GET HTTP ${res.status}`);
  return res.json();
}
