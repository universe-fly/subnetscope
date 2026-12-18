# SubnetScope

Evidence-linked due-diligence reports for Bittensor subnets. Enter a netuid
**or a subnet name**, get a one-page health & market report assembled live
from five Bittensor subnets — every figure cites its source (with a link),
and missing sections are marked with how to enable them instead of faked.

Built for the **2026 Bittensor Global Hackathon, Track 3 — Build with
Bittensor Subnets** (CP2 deadline 2026-12-22 23:59 UTC). Runs entirely on
free tiers; zero dependencies (Node ≥ 22 native TypeScript, no CDN assets).

## Quick start

```bash
cp .env.example .env   # optional — works without any keys
npm start              # http://localhost:8787/
```

- Home / search: `GET /` — type a netuid (`64`), `sn64`, or a name
  (`chutes`, `data universe`) and jump to the report
- HTML report: `GET /report?netuid=<n>` or `GET /report?q=<name-or-keyword>`
  (add `&archive=1` to save a snapshot)
- JSON API: `GET /api/report?netuid=<n>` or `GET /api/report?q=<name>`
- Health: `GET /healthz`

Ambiguous keywords (e.g. `q=compute`) return a candidate list instead of
guessing; unknown names return a friendly 404 with close matches.

## Snapshot comparison

Every report compares itself with the most recent archived snapshot for the
same netuid — read back from Hippius S3 (SN75, SigV4-signed ListObjectsV2 +
GET) with local `data/snapshots/` as fallback. The report page and JSON API
(`snapshotComparison`) show previous vs current overall/dimension scores,
RPC peers, EVM block height, GPU availability/prices, and discussion volume,
with ▲/▼ deltas. Metrics missing on either side show `n/a`, never estimated;
subnets without any archived snapshot get a labeled "no history yet" notice.
Comparison is computed before archiving, so a snapshot never compares
against itself. Live demo: https://subnetscope.onrender.com (Render Free).

## Citation verification

Every evidence item in a report gets a deterministic ID (`E1`, `E2`, … in
collector order), shown next to its row. The SN28 SayGM synthesis is
prompted to cite claims as `[E#]`, and after generation **every citation
is machine-checked against this report's actual evidence list**
(`src/citations.ts`, no second model call): `[E3]` must name an existing
evidence ID, a bracketed URL must match an evidence/sample-post URL from
this report, and legacy source labels (`[SN19 Blockmachine]`) must match
a collector, source, or label exactly. Verified citations render as
clickable anchors to their evidence row; unverified ones are flagged
`(unverified)` in place. The page and JSON API
(`synthesis.citationCheck`) show the tally, e.g. `Verified citations:
13/13`. The template fallback cites evidence IDs too, so it passes the
same check.

## SN13 timeout fallback

SN13's gRPC endpoint occasionally times out upstream (15s cap, no retry — a second wait would blow the report latency budget). Instead of
dropping the discussion dimension, the report then serves the SN13
section from the most recent archived Hippius snapshot that contains
discussion data (S3 first, local fallback, scanning a few snapshots
back) — badged `🕰 cached fallback`, with the snapshot timestamp, key,
and live error shown; never presented as live. Only timeouts fall back
(bad key / no credit stay errors), and with no usable snapshot the
dimension stays honestly unscored. Archived sample posts are re-run
through the current relevance filter, so trade-alert bots from
pre-filter snapshots never resurface; if re-filtering removes posts,
that snapshot's count is shown for context but excluded from scoring.
Snapshot comparison shows the SN13 metric as `n/a` while fallback is
active rather than faking a "no change" delta against itself.

## Subnet integrations

| Subnet | Role | Status |
|---|---|---|
| SN19 Blockmachine | Keyless decentralized RPC: peer health, sync state, EVM block height, on-chain subnet record probe; also the source of the name index (below) | ✅ live, no key |
| SN4 Targon | Public GPU inventory/pricing API: compute-cost context (cheapest available, median price, availability) | ✅ live, no key |
| SN13 Data Universe | X/Reddit discussion data for the subnet | ✅ live via native gRPC (`/sn13.v1.Sn13Service/OnDemandData`, hand-rolled protobuf over `node:http2`, no SDK dependency); needs `MACROCOSMOS_API_KEY` + `SN13_ENABLED=1`, limit 10/query (~$0.0015 at $0.15/1K records), trade-bot and off-target posts filtered out |
| SN28 SayGM | Inference synthesis of the cited assessment (OpenAI-compatible; SN64 Chutes / SN53 engy as alternates) | ✅ Live: real cited assessments via `deepseek-v4.1-flash` on the $1 starter credit (no card), ~$0.0001–0.0006/report; clearly-labeled template fallback on provider failure. SN1 Apex has no inference API (competition platform), so synthesis moved to SN28 |
| SN75 Hippius | Report snapshot archival (S3-compatible, OAuth free tier 2 GiB) | ✅ Live: Hub API + SigV4 PUT snapshot archival to Hippius S3 (local fallback labeled on failure) |

## Name search

`data/subnets.json` maps subnet names ↔ netuids (plus GitHub, website,
description). **Source: on-chain subnet identities read through the SN19
Blockmachine keyless RPC** (`subnetInfo_getSubnetInfo_v2`, scanned
netuid 0–255); the snapshot records its source, method, and fetch date,
and the report footer cites it. Subnets without an on-chain identity
(7 at last refresh) are reachable by netuid only. Runtime search reads
the snapshot only — no RPC calls, works offline.

```bash
npm run refresh-subnets   # regenerate data/subnets.json from SN19 RPC (free, no key)
```

## Homepage shortcuts & startup prewarm

The homepage offers one-click recommended reports (SN19 Blockmachine,
SN64 Chutes, SN4 Targon). On process start the server silently prewarms
SN19 and SN64 into the in-memory cache (sequential, non-blocking,
failures swallowed, once per start; disable with `PREWARM=0`), so the
first judge click opens instantly while free-tier credit burn stays
bounded to two reports per deploy/restart under the long cache TTL.

## Precaching popular subnets

```bash
npm run precache                  # SN1, 4, 8, 12, 13, 19, 64, 75
npm run precache -- 19 64 chutes  # or pick netuids/names
```

Each subnet goes through the full report pipeline sequentially and is
archived as a timestamped JSON snapshot to Hippius S3 (SN75; local
`data/snapshots/` fallback, labeled in the report, when S3 is unavailable). One SN13 query per subnet (limit 10 records, relevance-filtered); a failure
on one subnet never aborts the run, and re-running is safe.

## Architecture

```
src/
  collectors/   one module per subnet, unified CollectorResult<T>
    sn19.ts     JSON-RPC probes (system_health, eth_blockNumber, subnetInfo)
    sn4.ts      inventory API -> availability + price summary
    sn13.ts     Macrocosmos OnDemandData gRPC (key + flag gated)
    sn75.ts     Hub liveness + snapshot archival
  subnets.ts    name index (data/subnets.json): search, resolve, suggest;
                SCALE identity extraction shared with the refresh script
  scorecard.ts  transparent scoring; missing inputs score null, never faked
  snapshot.ts   current-vs-previous snapshot comparison (S3 read + local fallback);
                SN13 timeout fallback to the latest archived discussion data
  citations.ts  evidence IDs (E1..En) + deterministic citation verification
  synthesis.ts  SN28 SayGM assessment (Chutes/engy alternates), template fallback labeled
  report.ts     parallel collection + in-memory cache (CACHE_TTL_SECONDS)
  server.ts     zero-dependency HTTP server: search home, HTML report
                (score bars, linked evidence, responsive), JSON API
scripts/
  precache.ts         archive reports for popular subnets
  refresh-subnets.ts  rebuild the name index from SN19 on-chain identities
data/
  subnets.json        name <-> netuid snapshot with provenance
  snapshots/          archived report JSON (gitignored)
```

## Degradation strategy

Every collector returns `ok | missing | error` with a human-readable reason
**and a hint for how to enable or fix it**, shown in the report and the
JSON API. The report always renders: scorecard dimensions without inputs
are excluded from the overall score, archival failures never block a
report, and unknown/ambiguous search terms degrade to candidate lists.
Free-tier credit (SN13/SN28) is protected by aggressive caching and opt-in
flags so demo traffic cannot burn the balance.

## Configuration

See `.env.example`. All variables optional:

- `MACROCOSMOS_API_KEY` — SN13 (free credit on signup; does not include inference)
- `SN13_ENABLED` — set to `1` after verifying API shape/cost; `SN13_TIMEOUT_MS` overrides the 15s gRPC timeout; `SYNTHESIS_TIMEOUT_MS` caps the inference call (default 12s)
- `SAYGM_API_KEY` — SN28 inference synthesis ($1 starter credit, no card); `CHUTES_API_KEY` / `ENGY_API_KEY` alternates, `SYNTHESIS_ENABLED=0` forces template
- `HIPPIUS_S3_*` — snapshot archival bucket credentials
- `PORT`, `CACHE_TTL_SECONDS`
