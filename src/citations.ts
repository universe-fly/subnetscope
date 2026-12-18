import type { Citation, CitationCheck, Evidence, Report } from "./types.ts";

/** Deterministic citation verification for the synthesis assessment.
 *
 *  Every evidence item in a report gets a stable ID (E1, E2, … in
 *  collector order SN19 → SN4 → SN13 → SN75). The synthesis prompt asks
 *  the model to cite claims as [E#]; after generation each bracketed
 *  citation in the text is checked against this report's actual
 *  evidence list — no second model call, no fuzzy scoring:
 *
 *  - [E3]                       → evidence with id E3 must exist
 *  - [https://…]                → URL must match an evidence URL (or an
 *                                 SN13 sample-post URL) from this report
 *  - [SN19 Blockmachine]        → collector name, evidence source, or
 *    [SN13 OnDemandData (gRPC)]   evidence label must match exactly
 *                                 (case-insensitive)
 *
 *  Anything else is marked unverified and surfaced as such on the page
 *  and in the JSON API (synthesis.citationCheck), with verified/total
 *  counts. Verified citations link to the evidence row anchor. */

type Collectors = Report["collectors"];

/** Assign E1..En IDs to all evidence items, in collector order.
 *  Returns the next free index so late evidence (snapshot archival)
 *  can continue the sequence. */
export function assignEvidenceIds(collectors: Collectors): number {
  let n = 0;
  for (const collector of Object.values(collectors)) {
    for (const e of collector.evidence) e.id = `E${++n}`;
  }
  return n + 1;
}

interface IndexedEvidence {
  evidence: Evidence;
  collector: string;
}

function indexEvidence(collectors: Collectors): IndexedEvidence[] {
  const out: IndexedEvidence[] = [];
  for (const collector of Object.values(collectors)) {
    for (const evidence of collector.evidence) out.push({ evidence, collector: collector.subnet });
  }
  return out;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\/+$/, "");

function matchCitation(raw: string, index: IndexedEvidence[], postUrls: Set<string>): Citation {
  const text = raw.trim();
  const byId = /^e(\d+)$/i.exec(text);
  if (byId) {
    const hit = index.find((i) => i.evidence.id?.toLowerCase() === `e${byId[1]}`);
    if (hit) return verified(raw, hit);
    return { raw, status: "unverified" };
  }
  if (/^https?:\/\//i.test(text)) {
    const hit = index.find((i) => i.evidence.url && norm(i.evidence.url) === norm(text));
    if (hit) return verified(raw, hit);
    if (postUrls.has(norm(text))) {
      // A sample-post URL from this report's SN13 section.
      const sn13 = index.find((i) => i.collector.startsWith("SN13"));
      return sn13 ? { ...verified(raw, sn13), url: text } : { raw, status: "verified", url: text };
    }
    return { raw, status: "unverified" };
  }
  const hit = index.find(
    (i) => norm(i.collector) === norm(text) || norm(i.evidence.source) === norm(text) || norm(i.evidence.label) === norm(text),
  );
  return hit ? verified(raw, hit) : { raw, status: "unverified" };
}

function verified(raw: string, hit: IndexedEvidence): Citation {
  return {
    raw,
    status: "verified",
    evidenceId: hit.evidence.id,
    label: hit.evidence.label,
    source: hit.evidence.source,
    url: hit.evidence.url,
  };
}

/** Extract every bracketed citation from the synthesis text and verify
 *  each against the report's evidence. A bracket may hold several
 *  citations separated by ";" — each is checked separately. */
export function verifyCitations(text: string, collectors: Collectors): CitationCheck {
  const index = indexEvidence(collectors);
  const postUrls = new Set(
    (collectors.sn13.data?.samplePosts ?? []).flatMap((p) => (p.url ? [norm(p.url)] : [])),
  );
  const citations: Citation[] = [];
  for (const m of text.matchAll(/\[([^\[\]]+)\]/g)) {
    for (const part of m[1].split(";")) {
      if (part.trim()) citations.push(matchCitation(part, index, postUrls));
    }
  }
  return {
    verified: citations.filter((c) => c.status === "verified").length,
    total: citations.length,
    citations,
  };
}
