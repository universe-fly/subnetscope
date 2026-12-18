import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import type { CollectorResult, Sn13Data } from "../types.ts";
import { subnetByNetuid } from "../subnets.ts";

// SN13 Data Universe (Macrocosmos) — X/Reddit discussion data.
// Docs: https://datauniverse.macrocosmos.ai/docs/api/getting-started
// SDK:  https://github.com/macrocosm-os/macrocosmos-py (src/macrocosmos/resources/sn13.py)
//
// The Constellation API is native gRPC, not REST/JSON: TLS HTTP/2 to
// constellation.api.cloud.macrocosmos.ai:443, method
// /sn13.v1.Sn13Service/OnDemandData, protobuf OnDemandDataRequest body,
// `authorization: Bearer <key>` metadata. A plain JSON POST gets HTTP 464.
// To keep the project zero-dependency we hand-roll the small protobuf
// subset we need (string/repeated-string/int64 encode; Struct decode)
// on top of node:http2.
//
// Credit: free tier is $1, API records cost $0.15/1K. We fetch 10
// records (~$0.0015/call worst case) because most raw hits are trade-
// alert bots or posts about other subnets; relevance filtering below
// keeps only posts that actually discuss the target subnet. The report
// layer caches for 10 min, so this stays well inside the free tier.
const HOST = "https://constellation.api.cloud.macrocosmos.ai";
const METHOD_PATH = "/sn13.v1.Sn13Service/OnDemandData";
const LIMIT = 10;

// ---------- protobuf encode (subset) ----------
function varint(n: number): Buffer {
  const bytes: number[] = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}
function tag(field: number, wire: number): Buffer {
  return varint((field << 3) | wire);
}
function lenField(field: number, payload: Buffer): Buffer {
  return Buffer.concat([tag(field, 2), varint(payload.length), payload]);
}
function stringField(field: number, value: string): Buffer {
  return lenField(field, Buffer.from(value, "utf8"));
}

// OnDemandDataRequest: 1 source, 2 usernames[], 3 keywords[],
// 4 start_date?, 5 end_date?, 6 limit?, 7 keyword_mode?, 8 url?
function queryKeywords(netuid: number): string[] {
  const name = subnetByNetuid(netuid)?.name?.trim();
  const keywords = [`subnet ${netuid}`, `SN${netuid}`];
  // The subnet's own name is the strongest discussion signal. A bare
  // "Bittensor" keyword is deliberately NOT used: it floods the result
  // set with generic ecosystem posts and trade-alert bots. Names that
  // are also ordinary words ("Chutes" = kicks in Portuguese) are
  // kept bare (phrase queries time out upstream); the relevance
  // filter below requires Bittensor context for generic names.
  if (name && name.length >= 3) {
    // Bare name keywords are a trap both ways: generic names flood
    // "any" mode with unrelated posts (Portuguese "chutes" = kicks),
    // while rare coined names (blockmachine, Hippius) make the
    // upstream search time out. Subnet-id keywords plus the project's
    // likely X handle return fast, on-target discussion.
    keywords.push(`${name.toLowerCase().replace(/\s+/g, "")}_ai`);
  }
  return keywords;
}

function encodeRequest(netuid: number): Buffer {
  const start = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  // NOTE: keyword_mode "all" and phrase keywords time out upstream, so
  // generic names rely on the relevance filter's context requirement.
  const keywords = queryKeywords(netuid);
  return Buffer.concat([
    stringField(1, "X"),
    ...keywords.map((k) => stringField(3, k)),
    stringField(4, start),
    Buffer.concat([tag(6, 0), varint(LIMIT)]),
    stringField(7, "any"),
  ]);
}

// ---------- relevance filtering ----------
// Raw SN13 hits are dominated by automated trade broadcasts (e.g.
// bittensor_alert "SUBNET 51 BUY ... $TAO ... ALPHA Wallet 5...") and
// posts about other subnets. A post is only shown if it actually
// discusses the target subnet.
const BOT_USERNAME = /(alert|whale|tracker|signals?|bot)$|_alert|alert_/i;
// Automated trade broadcasts have a rigid shape: "SUBNET 51 #LiumIo BUY
// 🐬 883 $TAO · $128K · 8,502 ALPHA Wallet 5FsdkKm…". Match that shape,
// not ordinary discussion that happens to contain the words buy/TAO.
const TRADE_BROADCAST =
  /\bsubnet\s*\d+\b[^.]{0,60}\b(BUY|SELL)\b|\b(BUY|SELL)\b[^.]{0,30}[\d,]+\s*\$TAO|ALPHA\s+Wallet|Wallet\s+5[A-Za-z0-9]{4,}|accumulation detected|conviction entering|fresh conviction|major subnet accumulation/i;

interface RawPost {
  username: string;
  text: string;
  url?: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Names that are also ordinary English words need Bittensor context in
// the same post before they count as a target mention.
const GENERIC_NAMES = new Set(["apex", "chutes", "templar", "gradients", "nineteen", "data universe", "vanta", "horde", "targon"]);

export function filterRelevantPosts(posts: RawPost[], netuid: number): RawPost[] {
  const name = subnetByNetuid(netuid)?.name?.trim().toLowerCase();
  const targetPatterns = [
    new RegExp(`\\bsubnet\\s*#?${netuid}\\b`, "i"),
    new RegExp(`\\bsn\\s?${netuid}\\b`, "i"),
    new RegExp(`\\bnetuid\\s*#?${netuid}\\b`, "i"),
  ];
  const namePattern =
    name && name.length >= 3 ? new RegExp(`\\b${escapeRegExp(name)}\\b`, "i") : null;
  const seen = new Set<string>();
  const kept: { post: RawPost; score: number }[] = [];

  for (const post of posts) {
    const text = post.text;
    if (!text) continue;
    // 1. Trade-broadcast bots and automated buy/sell alerts.
    if (BOT_USERNAME.test(post.username)) continue;
    if (TRADE_BROADCAST.test(text)) continue;
    // 2. Posts that name a different subnet and never mention the target.
    const mentioned = new Set<number>();
    for (const m of text.matchAll(/\b(?:subnet|sn|netuid)\s*#?(\d{1,3})\b/gi)) {
      mentioned.add(Number(m[1]));
    }
    const mentionsTargetById = targetPatterns.some((re) => re.test(text));
    let mentionsTargetByName = namePattern ? namePattern.test(text) : false;
    if (mentionsTargetByName && name && GENERIC_NAMES.has(name)) {
      mentionsTargetByName =
        /\b(bittensor|tao|subnet|netuid|alpha|revenue|buybacks?|investors?|inference|gpu|validators?|miners?|emissions?|staking)\b|@\w*(?:bittensor|tao)\w*/i.test(
          text,
        );
    }
    if (!mentionsTargetById && !mentionsTargetByName) continue;
    if (mentioned.size > 0 && !mentioned.has(netuid) && !mentionsTargetByName) continue;
    // 3. Near-duplicate reposts of the same text.
    const dedupeKey = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    kept.push({ post, score: (mentionsTargetByName ? 2 : 0) + (mentionsTargetById ? 1 : 0) });
  }
  return kept.sort((a, b) => b.score - a.score).map((k) => k.post);
}

// ---------- protobuf decode (subset) ----------
type Field = { wire: number; varint?: bigint; bytes?: Buffer };

function decodeMessage(buf: Buffer): Map<number, Field[]> {
  const out = new Map<number, Field[]>();
  let pos = 0;
  const readVarint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const b = buf[pos++];
      result |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return result;
      shift += 7n;
    }
  };
  while (pos < buf.length) {
    const key = Number(readVarint());
    const fieldNo = key >> 3;
    const wire = key & 7;
    let field: Field;
    if (wire === 0) field = { wire, varint: readVarint() };
    else if (wire === 2) {
      const len = Number(readVarint());
      field = { wire, bytes: buf.subarray(pos, pos + len) };
      pos += len;
    } else if (wire === 1) {
      field = { wire, bytes: buf.subarray(pos, pos + 8) };
      pos += 8;
    } else if (wire === 5) {
      field = { wire, bytes: buf.subarray(pos, pos + 4) };
      pos += 4;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
    const list = out.get(fieldNo) ?? [];
    list.push(field);
    out.set(fieldNo, list);
  }
  return out;
}

// google.protobuf.Value / Struct / ListValue -> plain JS
function decodeValue(buf: Buffer): unknown {
  const fields = decodeMessage(buf);
  if (fields.has(3)) return fields.get(3)![0].bytes!.toString("utf8");
  if (fields.has(2)) return fields.get(2)![0].bytes!.readDoubleLE(0);
  if (fields.has(4)) return fields.get(4)![0].varint !== 0n;
  if (fields.has(5)) return decodeStruct(fields.get(5)![0].bytes!);
  if (fields.has(6)) {
    const list = decodeMessage(fields.get(6)![0].bytes!);
    return (list.get(1) ?? []).map((f) => decodeValue(f.bytes!));
  }
  return null;
}
function decodeStruct(buf: Buffer): Record<string, unknown> {
  const fields = decodeMessage(buf);
  const out: Record<string, unknown> = {};
  for (const entry of fields.get(1) ?? []) {
    const kv = decodeMessage(entry.bytes!);
    const k = kv.get(1)?.[0].bytes?.toString("utf8");
    const v = kv.get(2)?.[0].bytes;
    if (k !== undefined && v) out[k] = decodeValue(v);
  }
  return out;
}

// ---------- gRPC unary call over node:http2 ----------
// node:http2 ignores HTTPS_PROXY, so when a proxy is configured (some
// sandboxes require one for egress) we open an HTTP CONNECT tunnel first
// and run TLS+h2 over it. No proxy env -> direct connection.
function connectSession(): Promise<http2.ClientHttp2Session> {
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  if (!proxy) return Promise.resolve(http2.connect(HOST));
  const target = new URL(HOST);
  const proxyUrl = new URL(proxy);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(proxyUrl.port || 3128), proxyUrl.hostname, () => {
      const auth =
        proxyUrl.username || proxyUrl.password
          ? `\r\nProxy-Authorization: Basic ${Buffer.from(
              `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
            ).toString("base64")}`
          : "";
      socket.write(
        `CONNECT ${target.hostname}:443 HTTP/1.1\r\nHost: ${target.hostname}:443${auth}\r\n\r\n`,
      );
    });
    socket.setTimeout(15_000, () => reject(new Error("proxy CONNECT timeout")));
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onData);
      const head = buf.subarray(0, end).toString("latin1");
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        socket.destroy();
        reject(new Error(`proxy CONNECT failed: ${head.split("\r\n")[0]}`));
        return;
      }
      const rest = buf.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      const tlsSocket = tls.connect({ socket, servername: target.hostname, ALPNProtocols: ["h2"] });
      tlsSocket.once("secureConnect", () => {
        resolve(http2.connect(HOST, { createConnection: () => tlsSocket }));
      });
      tlsSocket.once("error", reject);
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

async function grpcCall(payload: Buffer, apiKey: string): Promise<Buffer> {
  const session = await connectSession();
  return new Promise((resolve, reject) => {
    const fail = (err: Error) => {
      session.close();
      reject(err);
    };
    session.on("error", fail);
    const frame = Buffer.alloc(5 + payload.length);
    frame[0] = 0; // uncompressed
    frame.writeUInt32BE(payload.length, 1);
    payload.copy(frame, 5);

    const req = session.request({
      ":method": "POST",
      ":path": METHOD_PATH,
      "content-type": "application/grpc",
      "user-agent": "subnetscope/0.1 (node http2)",
      te: "trailers",
      authorization: `Bearer ${apiKey}`,
      "x-source": "SubnetScope",
    });
    const timeoutMs = Number(process.env.SN13_TIMEOUT_MS ?? 15_000);
    req.setTimeout(timeoutMs, () =>
      fail(new Error(`SN13 gRPC timeout after ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`}`)),
    );

    let grpcStatus: string | undefined;
    let grpcMessage: string | undefined;
    const chunks: Buffer[] = [];
    req.on("response", (headers) => {
      grpcStatus = headers["grpc-status"] as string | undefined;
      grpcMessage = headers["grpc-message"] as string | undefined;
    });
    req.on("trailers", (trailers) => {
      grpcStatus = (trailers["grpc-status"] as string | undefined) ?? grpcStatus;
      grpcMessage = (trailers["grpc-message"] as string | undefined) ?? grpcMessage;
    });
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", fail);
    req.on("end", () => {
      session.close();
      if (grpcStatus !== undefined && grpcStatus !== "0") {
        const msg = grpcMessage ? decodeURIComponent(grpcMessage) : "";
        reject(new Error(`gRPC status ${grpcStatus}${msg ? `: ${msg}` : ""}`));
        return;
      }
      const body = Buffer.concat(chunks);
      // Strip gRPC frame headers (1 byte flag + 4 byte length), possibly several.
      const messages: Buffer[] = [];
      let pos = 0;
      while (pos + 5 <= body.length) {
        const len = body.readUInt32BE(pos + 1);
        messages.push(body.subarray(pos + 5, pos + 5 + len));
        pos += 5 + len;
      }
      if (messages.length === 0) {
        reject(new Error(`empty gRPC response (grpc-status=${grpcStatus ?? "none"})`));
        return;
      }
      resolve(Buffer.concat(messages));
    });
    req.end(frame);
  });
}

export async function collectSn13(netuid: number): Promise<CollectorResult<Sn13Data>> {
  const base = { subnet: "SN13 Data Universe", fetchedAt: new Date().toISOString() };
  const key = process.env.MACROCOSMOS_API_KEY;
  if (!key) {
    return { ...base, status: "missing", reason: "MACROCOSMOS_API_KEY not configured", hint: "Sign up for free Macrocosmos credit, put MACROCOSMOS_API_KEY in .env and set SN13_ENABLED=1 (see .env.example).", evidence: [] };
  }
  if (process.env.SN13_ENABLED !== "1") {
    return { ...base, status: "missing", reason: "SN13 live calls disabled", hint: "Set SN13_ENABLED=1 in .env. Each report makes one query capped at 10 records (~$0.0015 at $0.15/1K), relevance-filtered, cached for CACHE_TTL_SECONDS.", evidence: [] };
  }
  const started = Date.now();
  try {
    // No retry on timeout: a second 15s wait would blow the report
    // latency budget, and the caller falls back to the latest archived
    // SN13 snapshot (labeled cached) instead.
    const raw = await grpcCall(encodeRequest(netuid), key);
    // OnDemandDataResponse: 1 status, 2 data[] (Struct), 3 meta (Struct)
    const fields = decodeMessage(raw);
    const status = fields.get(1)?.[0].bytes?.toString("utf8") ?? "unknown";
    const posts = (fields.get(2) ?? []).map((f) => decodeStruct(f.bytes!));
    if (status !== "success" && posts.length === 0) {
      throw new Error(`SN13 returned status "${status}" with no data`);
    }
    const rawPosts: RawPost[] = posts.map((p) => {
      const tweet = p.tweet as Record<string, unknown> | undefined;
      const rawText = [p.content, p.text, p.title, p.body, tweet?.text, tweet?.content].find(
        (v) => typeof v === "string" && v.trim().length > 0,
      ) as string | undefined;
      const user = (p.user as Record<string, unknown> | undefined)?.username;
      return {
        username: typeof user === "string" ? user : "",
        text: rawText ? rawText.replace(/\s+/g, " ").trim() : "",
        url: typeof p.uri === "string" ? p.uri : undefined,
      };
    });
    if (process.env.SN13_DEBUG === "1") {
      for (const p of rawPosts) console.error(`[sn13-debug] ${p.username}: ${p.text.slice(0, 160)}`);
    }
    const relevant = filterRelevantPosts(rawPosts, netuid);
    const samplePosts = relevant.slice(0, 5).map((p) => ({
      title: `${p.username ? `${p.username}: ` : ""}${p.text.slice(0, 140) || "(untitled)"}`,
      url: p.url,
    }));
    return {
      ...base,
      status: "ok",
      latencyMs: Date.now() - started,
      data: { postCount: relevant.length, samplePosts },
      evidence: [
        { label: "Relevant discussion posts (X, last 7d)", value: `${relevant.length} of ${posts.length} fetched, after removing trade-alert bots and off-target posts`, source: "SN13 OnDemandData (gRPC)", url: "https://datauniverse.macrocosmos.ai/docs/api/getting-started" },
        { label: "Query", value: `keywords any of [${queryKeywords(netuid).join(", ")}], limit ${LIMIT}`, source: "SN13 OnDemandData (gRPC)", url: "https://datauniverse.macrocosmos.ai/docs/api/getting-started" },
      ],
    };
  } catch (err) {
    return { ...base, status: "error", latencyMs: Date.now() - started, reason: `SN13 call failed: ${(err as Error).message}`, hint: "Check MACROCOSMOS_API_KEY validity and remaining free credit; the rest of the report is unaffected.", evidence: [] };
  }
}
