import { readFileSync } from "node:fs";

// Subnet name <-> netuid mapping.
//
// Source of truth: on-chain subnet identities read through the SN19
// Blockmachine keyless RPC (`subnetInfo_getSubnetInfo_v2`), snapshotted
// into data/subnets.json by scripts/refresh-subnets.ts. The snapshot
// carries its own provenance (source, method, fetchedAt) so the report
// can cite where a name came from and how fresh it is. Runtime search
// reads the snapshot only — no RPC calls, no keys, works offline.

export interface SubnetEntry {
  netuid: number;
  name: string;
  github?: string;
  url?: string;
  description?: string;
}

export interface SubnetIndexMeta {
  source: string;
  method: string;
  fetchedAt: string;
  count: number;
}

interface SubnetIndex {
  meta: SubnetIndexMeta;
  subnets: SubnetEntry[];
}

const EMPTY: SubnetIndex = {
  meta: { source: "unavailable", method: "data/subnets.json missing — run npm run refresh-subnets", fetchedAt: "", count: 0 },
  subnets: [],
};

function loadIndex(): SubnetIndex {
  try {
    const raw = readFileSync(new URL("../data/subnets.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as SubnetIndex;
    if (Array.isArray(parsed.subnets) && parsed.meta) return parsed;
  } catch {
    // fall through to empty index; search degrades to netuid-only
  }
  return EMPTY;
}

const index = loadIndex();

export function subnetIndexMeta(): SubnetIndexMeta {
  return index.meta;
}

export function subnetByNetuid(netuid: number): SubnetEntry | null {
  return index.subnets.find((s) => s.netuid === netuid) ?? null;
}

// ---------- on-chain identity extraction (used by refresh script) ----------

// subnetInfo_getSubnetInfo_v2 returns SCALE bytes for Option<SubnetInfoV2>.
// The identity block inside is a run of consecutive Vec<u8> fields:
// name, github_repo, contact, url, discord, description, logo_url, ...
// We locate the longest such run that contains a URL; field 0 is the name.
// This avoids hard-coding the full SubnetInfoV2 layout, which changes
// across runtime upgrades.
function compactLen(b: number[], pos: number): { len: number; next: number } | null {
  const x = b[pos];
  if (x === undefined) return null;
  const mode = x & 3;
  if (mode === 0) return { len: x >> 2, next: pos + 1 };
  if (mode === 1) {
    if (pos + 1 >= b.length) return null;
    return { len: (x >> 2) | (b[pos + 1] << 6), next: pos + 2 };
  }
  if (mode === 2) {
    if (pos + 3 >= b.length) return null;
    return { len: ((x >> 2) | (b[pos + 1] << 6) | (b[pos + 2] << 14) | (b[pos + 3] << 22)) >>> 0, next: pos + 4 };
  }
  return null;
}

function vecAt(b: number[], pos: number): { value: string; next: number } | null {
  const c = compactLen(b, pos);
  if (!c || c.len > 2000 || c.next + c.len > b.length) return null;
  const value = Buffer.from(b.slice(c.next, c.next + c.len)).toString("utf8");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return null;
  return { value, next: c.next + c.len };
}

export function extractIdentity(bytes: number[]): string[] | null {
  let best: { score: number; fields: string[] } | null = null;
  for (let i = 0; i < bytes.length; i++) {
    const fields: string[] = [];
    let pos = i;
    for (let k = 0; k < 10; k++) {
      const v = vecAt(bytes, pos);
      if (!v) break;
      fields.push(v.value);
      pos = v.next;
    }
    const nonEmpty = fields.filter((f) => f.length > 0);
    const hasUrl = fields.some((f) => /^https?:\/\//.test(f));
    const nameOk =
      fields[0] !== undefined &&
      fields[0].length >= 2 &&
      fields[0].length <= 64 &&
      !/^https?:\/\//.test(fields[0]) &&
      !fields[0].includes("@");
    if (fields.length >= 4 && nonEmpty.length >= 3 && hasUrl && nameOk) {
      const score = fields.length * 1000 + nonEmpty.join("").length;
      if (!best || score > best.score) best = { score, fields };
    }
  }
  return best?.fields ?? null;
}

// ---------- search ----------

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function compact(s: string): string {
  return normalize(s).replace(/ /g, "");
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

export interface SubnetMatch {
  entry: SubnetEntry;
  score: number;
  matchedOn: "name" | "repo/url" | "description";
}

export function searchSubnets(query: string, limit = 8): SubnetMatch[] {
  const q = normalize(query);
  const qc = compact(query);
  if (!q) return [];
  const tokens = q.split(" ");
  const matches: SubnetMatch[] = [];
  for (const entry of index.subnets) {
    const name = normalize(entry.name);
    const nameC = compact(entry.name);
    let score = 0;
    let matchedOn: SubnetMatch["matchedOn"] = "name";
    if (name === q || nameC === qc) score = 100;
    else if (name.startsWith(q) || nameC.startsWith(qc)) score = 85;
    else if (tokens.every((t) => name.split(" ").includes(t))) score = 80;
    else if (name.includes(q) || nameC.includes(qc)) score = 70;
    else if (tokens.every((t) => name.includes(t))) score = 65;
    else if (compact(`${entry.github ?? ""} ${entry.url ?? ""}`).includes(qc)) {
      score = 50;
      matchedOn = "repo/url";
    } else if (entry.description && tokens.every((t) => normalize(entry.description as string).includes(t))) {
      score = 30;
      matchedOn = "description";
    }
    if (score > 0) matches.push({ entry, score, matchedOn });
  }
  return matches.sort((a, b) => b.score - a.score || a.entry.netuid - b.entry.netuid).slice(0, limit);
}

/** Near-miss suggestions for a query with no confident match. */
export function suggestSubnets(query: string, limit = 5): SubnetEntry[] {
  const qc = compact(query);
  if (!qc) return [];
  return index.subnets
    .map((entry) => ({ entry, dist: levenshtein(qc, compact(entry.name)) }))
    .filter(({ entry, dist }) => dist <= Math.max(2, Math.ceil(qc.length / 2)) || compact(entry.name).startsWith(qc.slice(0, 3)))
    .sort((a, b) => a.dist - b.dist || a.entry.netuid - b.entry.netuid)
    .slice(0, limit)
    .map(({ entry }) => entry);
}

export type QueryResolution =
  | { kind: "netuid"; netuid: number; entry: SubnetEntry | null }
  | { kind: "ambiguous"; matches: SubnetMatch[] }
  | { kind: "not-found"; suggestions: SubnetEntry[] };

/** Resolve a free-text query: "19", "sn19", "subnet 19", "chutes",
 *  "data universe", or a keyword. Ambiguous keyword hits are returned
 *  as candidates instead of guessing. */
export function resolveQuery(raw: string): QueryResolution {
  const q = raw.trim();
  const numeric = q.match(/^(?:sn|subnet)?\s*(\d{1,4})$/i);
  if (numeric) {
    const netuid = Number(numeric[1]);
    return { kind: "netuid", netuid, entry: subnetByNetuid(netuid) };
  }
  const matches = searchSubnets(q);
  const top = matches[0];
  if (top && top.score >= 65 && (matches.length === 1 || top.score > matches[1].score)) {
    return { kind: "netuid", netuid: top.entry.netuid, entry: top.entry };
  }
  if (matches.length > 0) return { kind: "ambiguous", matches };
  return { kind: "not-found", suggestions: suggestSubnets(q) };
}
