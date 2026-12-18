import { createServer, type ServerResponse } from "node:http";
import { buildReport } from "./report.ts";
import { resolveQuery, subnetByNetuid, subnetIndexMeta, type SubnetEntry } from "./subnets.ts";
import type { CollectorResult, Report, Sn13Data } from "./types.ts";

const PORT = Number(process.env.PORT ?? 8787);

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

const CSS = `
:root{color-scheme:light dark;--fg:#14181d;--muted:#5b6572;--bg:#fff;--card:#f6f7f9;--line:#dde2e8;
--ok:#15803d;--warn:#b45309;--err:#b91c1c;--accent:#1d4ed8;--bar:#e5e9ef}
@media(prefers-color-scheme:dark){:root{--fg:#e8ecf1;--muted:#9aa6b2;--bg:#101418;--card:#181e25;--line:#2a333e;--accent:#7aa7ff;--bar:#232c36}}
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:880px;margin:0 auto;padding:1.25rem 1rem 3rem;line-height:1.55;color:var(--fg);background:var(--bg);font-size:16px}
a{color:var(--accent)}
h1{font-size:1.6rem;line-height:1.25;margin:.4rem 0}
h2{font-size:1.15rem;margin:1.8rem 0 .6rem}
.meta,.src{color:var(--muted);font-size:.87rem}
.badge{font-size:.78rem;font-weight:600;padding:.12rem .5rem;border-radius:999px;border:1px solid var(--line);white-space:nowrap}
.badge.ok{color:var(--ok)}.badge.missing{color:var(--warn)}.badge.error{color:var(--err)}
.search{display:flex;gap:.5rem;margin:1rem 0;flex-wrap:wrap}
.search input{flex:1 1 220px;font-size:1rem;padding:.65rem .8rem;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--fg)}
.search button{font-size:1rem;padding:.65rem 1.1rem;border:0;border-radius:10px;background:var(--accent);color:#fff;cursor:pointer}
.chips{display:flex;gap:.45rem;flex-wrap:wrap;margin:.6rem 0}
.chips a{border:1px solid var(--line);border-radius:999px;padding:.25rem .7rem;text-decoration:none;font-size:.9rem}
.scorewrap{display:flex;align-items:center;gap:1.2rem;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:1rem 1.2rem;margin:1rem 0;flex-wrap:wrap}
.score{font-size:2.6rem;font-weight:800;line-height:1}
.dim{margin:.85rem 0}
.dim .row{display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap}
.bar{height:12px;background:var(--bar);border-radius:999px;overflow:hidden;margin:.3rem 0}
.bar>i{display:block;height:100%;border-radius:999px}
.bar .hi{background:var(--ok)}.bar .mid{background:#d97706}.bar .lo{background:var(--err)}
table{border-collapse:collapse;width:100%}
td{border-bottom:1px solid var(--line);padding:.5rem .6rem;vertical-align:top;overflow-wrap:anywhere}
td:first-child{width:34%}
.notice{border:1px solid var(--line);border-left:4px solid var(--warn);background:var(--card);border-radius:10px;padding:.7rem .9rem;margin:.6rem 0}
.notice.error{border-left-color:var(--err)}
.notice p{margin:.2rem 0}
.posts{padding-left:1.2rem}.posts li{margin:.35rem 0;overflow-wrap:anywhere}
pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);padding:1rem;border-radius:10px;font:inherit;font-size:.95rem}
.candidates li{margin:.45rem 0}
.unverified{color:var(--err);font-weight:600}
tr:target td{background:var(--card)}
@media(max-width:560px){body{font-size:15px;padding:1rem .8rem 2.5rem}h1{font-size:1.35rem}.score{font-size:2.1rem}
td{display:block;width:100%!important;border-bottom:0;padding:.2rem .2rem}tr{display:block;border-bottom:1px solid var(--line);padding:.45rem 0}}
`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`;
}

function searchForm(value = ""): string {
  return `<form class="search" action="/report" method="get" role="search">
<input name="q" value="${esc(value)}" placeholder="Netuid or subnet name — e.g. 64, chutes, data universe" aria-label="Netuid or subnet name" autocomplete="off">
<button type="submit">Get report</button></form>`;
}

const POPULAR = [1, 4, 8, 13, 19, 64, 75, 12];

function popularChips(): string {
  const chips = POPULAR.map((n) => {
    const name = subnetByNetuid(n)?.name;
    return `<a href="/report?netuid=${n}">SN${n}${name ? ` ${esc(name)}` : ""}</a>`;
  }).join("");
  return `<div class="chips">${chips}</div>`;
}

function indexProvenance(): string {
  const meta = subnetIndexMeta();
  return `<p class="meta">Name search covers ${meta.count} subnets from on-chain identities via ${esc(meta.source)} (${esc(meta.method)}), snapshot ${esc(meta.fetchedAt.slice(0, 10))}. Refresh with <code>npm run refresh-subnets</code>.</p>`;
}

function renderHome(): string {
  return page(
    "SubnetScope — Bittensor subnet due diligence",
    `<h1>SubnetScope</h1>
<p>Evidence-linked due-diligence reports for Bittensor subnets, assembled live from five subnets — every figure cites its source, and missing sections are marked instead of faked.</p>
${searchForm()}
<p class="meta">Popular:</p>${popularChips()}
${indexProvenance()}
<p class="meta">JSON API: <code>/api/report?netuid=19</code> or <code>/api/report?q=chutes</code></p>`,
  );
}

function scoreBar(score: number | null): string {
  if (score === null) return `<div class="bar" aria-hidden="true"></div>`;
  const cls = score >= 70 ? "hi" : score >= 45 ? "mid" : "lo";
  return `<div class="bar" role="img" aria-label="${score} out of 100"><i class="${cls}" style="width:${score}%"></i></div>`;
}

function collectorSection(c: CollectorResult<unknown>): string {
  const badge = c.fallback
    ? "🕰 cached fallback"
    : c.status === "ok"
      ? "✅ live"
      : c.status === "missing"
        ? "⏳ not enabled"
        : "⚠️ error";
  const badgeCls = c.fallback ? "missing" : c.status;
  const rows = c.evidence
    .map(
      (e) =>
        `<tr${e.id ? ` id="evidence-${esc(e.id)}"` : ""}><td>${e.id ? `<span class="src">[${esc(e.id)}]</span> ` : ""}${esc(e.label)}</td><td><strong>${esc(e.value)}</strong></td>` +
        `<td class="src">${e.url ? `<a href="${esc(e.url)}" rel="noopener noreferrer">${esc(e.source)}</a>` : esc(e.source)}</td></tr>`,
    )
    .join("");
  const posts = (c.data as Sn13Data | undefined)?.samplePosts;
  const postList = posts?.length
    ? `<p class="meta">Sample discussion posts (SN13):</p><ul class="posts">${posts
        .map((p) => `<li>${p.url ? `<a href="${esc(p.url)}" rel="noopener noreferrer">${esc(p.title)}</a>` : esc(p.title)}</li>`)
        .join("")}</ul>`
    : "";
  const notice =
    c.status !== "ok"
      ? `<div class="notice ${c.status === "error" ? "error" : ""}"><p><strong>${c.status === "missing" ? "Not included yet:" : "Couldn't load this section:"}</strong> ${esc(c.reason ?? c.status)}</p>${
          c.hint ? `<p class="meta">How to enable/fix: ${esc(c.hint)}</p>` : ""
        }<p class="meta">This dimension is excluded from the overall score — never estimated.</p></div>`
      : "";
  const fallbackNotice = c.fallback
    ? `<div class="notice"><p><strong>Fallback from cached snapshot ${esc(c.fallback.snapshotAt)}</strong> (${c.fallback.source === "hippius-s3" ? "Hippius S3" : "local"} archive${c.fallback.snapshotKey ? `, <code>${esc(c.fallback.snapshotKey)}</code>` : ""}). Live collection failed: ${esc(c.fallback.liveError)}. Figures below are as archived then — not live data.</p></div>`
    : "";
  return `<section>
<h2>${esc(c.subnet)} <span class="badge ${badgeCls}">${badge}</span></h2>
${fallbackNotice}
${notice}
${rows ? `<table>${rows}</table>` : ""}
${postList}
<p class="meta">fetched ${esc(c.fetchedAt)}${c.latencyMs !== undefined ? ` · ${c.latencyMs} ms` : ""}</p>
</section>`;
}

function fmtMetric(v: number | null, unit: string): string {
  if (v === null) return "n/a";
  const n = unit === "$/hr" ? `$${v}` : v.toLocaleString("en-US");
  return unit === "/100" ? `${n}/100` : unit === "$/hr" ? `${n}/hr` : n;
}

function comparisonSection(r: Report): string {
  const cmp = r.snapshotComparison;
  if (!cmp || cmp.status !== "ok") {
    return `<h2>Snapshot comparison</h2>
<div class="notice"><p>${esc(cmp?.note ?? "No archived snapshot for this subnet yet.")}</p></div>`;
  }
  const rows = cmp.metrics
    .map((m) => {
      const delta =
        m.delta === null ? "n/a" : m.delta === 0 ? "— no change" : `${m.delta > 0 ? "▲ +" : "▼ "}${m.delta.toLocaleString("en-US")}`;
      return `<tr><td>${esc(m.label)}</td><td>${esc(fmtMetric(m.previous, m.unit))}</td><td><strong>${esc(fmtMetric(m.current, m.unit))}</strong></td><td>${esc(delta)}</td></tr>`;
    })
    .join("");
  return `<h2>Snapshot comparison</h2>
<p class="meta">${esc(cmp.note)}${cmp.previousAt ? ` Previous snapshot: ${esc(cmp.previousAt)}.` : ""}${cmp.snapshotKey ? ` <code>${esc(cmp.snapshotKey)}</code>` : ""}</p>
<table><tr><td><strong>Metric</strong></td><td><strong>Previous</strong></td><td><strong>Current</strong></td><td><strong>Change</strong></td></tr>${rows}</table>`;
}

/** Render synthesis text with citations checked against the evidence
 *  list: verified citations link to their evidence row, unverified ones
 *  are flagged in place instead of silently trusted. */
function renderSynthesis(r: Report): string {
  const check = r.synthesis.citationCheck;
  const queues = new Map<string, NonNullable<Report["synthesis"]["citationCheck"]>["citations"]>();
  for (const c of check?.citations ?? []) {
    const q = queues.get(c.raw.trim()) ?? [];
    q.push(c);
    queues.set(c.raw.trim(), q);
  }
  const html = esc(r.synthesis.text).replace(/\[([^\[\]]+)\]/g, (whole, inner: string) => {
    const parts = inner.split(";").map((p) => {
      const key = p.trim();
      const citation = queues.get(key)?.shift();
      if (!citation) return esc(p);
      if (citation.status === "verified" && citation.evidenceId) {
        return `<a href="#evidence-${esc(citation.evidenceId)}" title="${esc(citation.label ?? "")} — ${esc(citation.source ?? "")}">${esc(p)}</a>`;
      }
      if (citation.status === "verified") return esc(p);
      return `<span class="unverified" title="No matching evidence in this report">${esc(p)} (unverified)</span>`;
    });
    return `[${parts.join(";")}]`;
  });
  const stats = check
    ? `<p class="meta">Verified citations: ${check.verified}/${check.total} — every citation above was checked against this report's evidence list; verified ones link to their evidence row${check.verified < check.total ? ", unverified ones are flagged in place" : ""}.</p>`
    : "";
  return `<pre>${html}</pre>${stats}`;
}

function renderReport(r: Report): string {
  const title = `Subnet ${r.netuid}${r.subnetName ? ` — ${r.subnetName}` : ""}`;
  const entry = subnetByNetuid(r.netuid);
  const identityLinks = entry
    ? `<p class="meta">${[entry.github ? `<a href="${esc(entry.github)}" rel="noopener noreferrer">GitHub</a>` : "", entry.url ? `<a href="${esc(entry.url)}" rel="noopener noreferrer">Website</a>` : ""]
        .filter(Boolean)
        .join(" · ")}${entry.description ? ` — ${esc(entry.description)}` : ""}</p>`
    : "";
  const dims = r.scorecard
    .map(
      (d) => `<div class="dim"><div class="row"><span>${esc(d.name)}</span><strong>${d.score === null ? "not scored" : `${d.score}/100`}</strong></div>
${scoreBar(d.score)}<p class="meta">${esc(d.note)}</p></div>`,
    )
    .join("");
  const scored = r.scorecard.filter((d) => d.score !== null).length;
  return page(
    `SubnetScope — ${title} report`,
    `<p class="meta"><a href="/">← SubnetScope</a></p>
<h1>${esc(title)} due-diligence report</h1>
${identityLinks}
<p class="meta">Generated ${esc(r.generatedAt)} · evidence-linked, free-tier data only</p>
${searchForm()}
<div class="scorewrap"><div class="score">${r.overallScore === null ? "n/a" : `${r.overallScore}<span class="meta">/100</span>`}</div>
<div>Overall score across ${scored} of ${r.scorecard.length} dimensions with data${r.collectors.sn13.fallback ? " (discussion heat from a cached SN13 snapshot, labeled below)" : ""}.<br><span class="meta">Dimensions without inputs are excluded, never faked.</span></div></div>
<h2>Scorecard</h2>${dims}
${comparisonSection(r)}
${collectorSection(r.collectors.sn19)}
${collectorSection(r.collectors.sn4)}
${collectorSection(r.collectors.sn13)}
${collectorSection(r.collectors.sn75)}
<h2>Assessment <span class="badge">${esc(r.synthesis.mode)}</span></h2>
${renderSynthesis(r)}
<p class="meta">JSON: <a href="/api/report?netuid=${r.netuid}">/api/report?netuid=${r.netuid}</a> · archive a snapshot: <a href="/report?netuid=${r.netuid}&amp;archive=1">/report?netuid=${r.netuid}&amp;archive=1</a></p>
${indexProvenance()}`,
  );
}

function candidateList(entries: SubnetEntry[]): string {
  if (!entries.length) return "";
  return `<ul class="candidates">${entries
    .map((e) => `<li><a href="/report?netuid=${e.netuid}">SN${e.netuid} — ${esc(e.name)}</a>${e.description ? ` <span class="meta">${esc(e.description)}</span>` : ""}</li>`)
    .join("")}</ul>`;
}

function renderAmbiguous(query: string, entries: SubnetEntry[]): string {
  return page(
    `SubnetScope — "${query}" matches several subnets`,
    `<p class="meta"><a href="/">← SubnetScope</a></p>
<h1>"${esc(query)}" matches several subnets</h1>
<p>Pick the one you meant — SubnetScope won't guess:</p>
${candidateList(entries)}
${searchForm(query)}
${indexProvenance()}`,
  );
}

function renderNotFound(query: string, suggestions: SubnetEntry[]): string {
  return page(
    `SubnetScope — no subnet found for "${query}"`,
    `<p class="meta"><a href="/">← SubnetScope</a></p>
<h1>No subnet found for "${esc(query)}"</h1>
<p>It may be a typo, a subnet without an on-chain identity yet, or not registered. Try a netuid (e.g. <a href="/report?netuid=64">64</a>) or one of these close matches:</p>
${candidateList(suggestions) || '<p class="meta">No close matches in the name index.</p>'}
${searchForm(query)}
<p class="meta">Popular:</p>${popularChips()}
${indexProvenance()}`,
  );
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body, null, 2));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/" && !url.searchParams.has("netuid") && !url.searchParams.has("q")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(renderHome());
      return;
    }
    if (url.pathname === "/" || url.pathname === "/report" || url.pathname === "/api/report") {
      const isApi = url.pathname === "/api/report";
      const q = url.searchParams.get("q")?.trim();
      const netuidParam = url.searchParams.get("netuid");
      let netuid: number;
      if (q) {
        const resolved = resolveQuery(q);
        if (resolved.kind === "ambiguous") {
          if (isApi) {
            sendJson(res, 200, {
              query: q,
              ambiguous: true,
              candidates: resolved.matches.map((m) => ({ netuid: m.entry.netuid, name: m.entry.name, matchedOn: m.matchedOn, score: m.score })),
              hint: "Re-query with a candidate netuid, e.g. /api/report?netuid=" + resolved.matches[0].entry.netuid,
            });
          } else {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(renderAmbiguous(q, resolved.matches.map((m) => m.entry)));
          }
          return;
        }
        if (resolved.kind === "not-found") {
          if (isApi) {
            sendJson(res, 404, {
              error: `no subnet found for "${q}"`,
              suggestions: resolved.suggestions.map((e) => ({ netuid: e.netuid, name: e.name })),
              hint: "Try a netuid (e.g. /api/report?netuid=64) or a closer name; the name index only covers subnets with an on-chain identity.",
            });
          } else {
            res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" }).end(renderNotFound(q, resolved.suggestions));
          }
          return;
        }
        netuid = resolved.netuid;
      } else {
        netuid = Number(netuidParam ?? 19);
      }
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 4095) {
        if (isApi) sendJson(res, 400, { error: "netuid must be an integer 0-4095, or pass q=<subnet name>" });
        else res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" }).end(renderNotFound(netuidParam ?? "", []));
        return;
      }
      const report = await buildReport(netuid, { archive: url.searchParams.get("archive") === "1" });
      if (isApi) sendJson(res, 200, report);
      else res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(renderReport(report));
      return;
    }
    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    sendJson(res, 500, { error: (err as Error).message });
  }
});

server.listen(PORT, () => console.log(`SubnetScope listening on http://localhost:${PORT} — try /report?q=chutes or /report?netuid=19`));
