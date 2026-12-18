import type { Report } from "./types.ts";

// Inference synthesis via a Bittensor inference subnet (OpenAI-compatible
// chat completions). SN1 Apex no longer offers an inference API (it is a
// competition platform; the Macrocosmos SDK dropped ApexClient), so the
// assessment is routed to whichever inference subnet is configured, in
// priority order:
//
//   1. SN28 SayGM  — https://api.saygm.com/v1
//      Docs: https://docs.saygm.com/getting-started/quickstart/
//      Email/Google signup starts with a small credit ($1 for eligible new
//      accounts, per saygm.com/llms.txt), no card on file. Cheapest models
//      run ~$0.04-0.07/M input tokens, so the starting credit covers
//      thousands of cached reports. This is the zero-cost default path.
//   2. SN64 Chutes — https://llm.chutes.ai/v1
//      Docs: https://chutes.ai/docs/getting-started/first-api-request/
//      No free tier since 2026-03-15; needs a prepaid balance. Only used
//      when CHUTES_API_KEY is set (i.e. the operator already has credit).
//   3. SN53 engy   — https://api.engy.ai/v1
//      Docs: https://engy.ai/docs/api-reference/inference-api/create-chat-completion
//      Prepaid credits from $1, no free credit documented. Same rule:
//      only used when ENGY_API_KEY is set.
//
// Verified 2026-12-16: keyless calls to SayGM/Chutes return 401, the old
// SN19 Nineteen API (api.nineteen.ai) no longer resolves, and the existing
// MACROCOSMOS_API_KEY only unlocks SN13/Gravity data (no LLM endpoint).
// So a real synthesis needs one of the keys above; without any, or on any
// provider failure, we fall back to a clearly-labeled template synthesis
// assembled from the same live evidence — never a faked AI assessment.
// Set SYNTHESIS_ENABLED=0 to force the template path (credit protection).

interface Provider {
  mode: Report["synthesis"]["mode"];
  label: string; // human-readable subnet name for the source field
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
}

function providers(): Provider[] {
  return [
    {
      mode: "sn28-saygm",
      label: "SN28 SayGM",
      baseUrl: process.env.SAYGM_BASE_URL ?? "https://api.saygm.com/v1",
      apiKey: process.env.SAYGM_API_KEY,
      model: process.env.SAYGM_MODEL ?? "deepseek-v4.1-flash",
    },
    {
      mode: "sn64-chutes",
      label: "SN64 Chutes",
      baseUrl: process.env.CHUTES_BASE_URL ?? "https://llm.chutes.ai/v1",
      apiKey: process.env.CHUTES_API_KEY,
      model: process.env.CHUTES_MODEL ?? "google/gemma-4-31B-turbo-TEE",
    },
    {
      mode: "sn53-engy",
      label: "SN53 engy",
      baseUrl: process.env.ENGY_BASE_URL ?? "https://api.engy.ai/v1",
      apiKey: process.env.ENGY_API_KEY,
      model: process.env.ENGY_MODEL ?? "deepseek-v4.1-flash",
    },
  ];
}

export async function synthesize(report: Omit<Report, "synthesis">): Promise<Report["synthesis"]> {
  const failures: string[] = [];
  if (process.env.SYNTHESIS_ENABLED !== "0") {
    for (const provider of providers()) {
      if (!provider.apiKey) continue;
      try {
        const text = await chatCompletion(provider, report);
        return {
          mode: provider.mode,
          source: `${provider.label} inference (${provider.baseUrl}/chat/completions, model ${provider.model})`,
          model: provider.model,
          text,
        };
      } catch (err) {
        // Record only the status/message, never the key; try next provider.
        failures.push(`${provider.label}: ${(err as Error).message}`);
      }
    }
  }
  const reason =
    process.env.SYNTHESIS_ENABLED === "0"
      ? "SYNTHESIS_ENABLED=0"
      : failures.length
        ? `inference call failed (${failures.join("; ")})`
        : "no inference subnet API key configured (SAYGM_API_KEY / CHUTES_API_KEY / ENGY_API_KEY)";
  return {
    mode: "template-fallback",
    source: `template synthesis — ${reason}`,
    text: templateSynthesis(report, reason),
  };
}

async function chatCompletion(provider: Provider, report: Omit<Report, "synthesis">): Promise<string> {
  const res = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${provider.apiKey}` },
    body: JSON.stringify({
      model: provider.model,
      temperature: 0.2,
      max_tokens: 600,
      messages: [
        {
          role: "system",
          content:
            "You write concise, evidence-cited due-diligence assessments of Bittensor subnets. " +
            "Use ONLY the evidence provided; never invent figures. Cite every claim with the " +
            "evidence ID in brackets, e.g. [E3] — only IDs that appear in the evidence list " +
            "below; citations are machine-checked against that list and unverifiable ones " +
            "are flagged. Flag missing or cached-fallback sections and what to verify next. " +
            "Plain text, at most ~250 words.",
        },
        { role: "user", content: evidenceDigest(report) },
      ],
    }),
    signal: AbortSignal.timeout(Number(process.env.SYNTHESIS_TIMEOUT_MS ?? 12_000)),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const text = body.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("empty completion");
  return text;
}

// Compact, citation-carrying digest instead of the raw report JSON:
// cheaper on free credit and keeps the model anchored to sourced figures.
function evidenceDigest(report: Omit<Report, "synthesis">): string {
  const lines: string[] = [
    `Assess Bittensor subnet ${report.netuid}. Report generated ${report.generatedAt}.`,
    `Overall score: ${report.overallScore ?? "n/a (insufficient data)"}/100.`,
    "Scorecard:",
    ...report.scorecard.map(
      (d) => `- ${d.name}: ${d.score === null ? "not scored" : `${d.score}/100`} — ${d.note}`,
    ),
    "Evidence:",
  ];
  for (const collector of Object.values(report.collectors)) {
    if (collector.status !== "ok") {
      lines.push(`- ${collector.subnet}: ${collector.status} (${collector.reason ?? "no reason given"})`);
      continue;
    }
    if (collector.fallback) {
      lines.push(
        `- ${collector.subnet}: CACHED FALLBACK from snapshot ${collector.fallback.snapshotAt} (live call failed: ${collector.fallback.liveError}) — describe as cached, not live.`,
      );
    }
    for (const e of collector.evidence) {
      lines.push(`- [${e.id ?? "?"}] ${e.label}: ${e.value} (${e.source})`);
    }
  }
  return lines.join("\n");
}

function templateSynthesis(report: Omit<Report, "synthesis">, reason: string): string {
  const lines: string[] = [
    `Template synthesis — ${reason}; every figure below is collector evidence from this report.`,
    `Subnet ${report.netuid} report generated ${report.generatedAt}. Overall score: ${report.overallScore ?? "n/a (insufficient data)"}/100 across ${report.scorecard.filter((d) => d.score !== null).length} scored dimensions.`,
  ];
  for (const dim of report.scorecard) {
    // Cite the first evidence item of the dimension's collector so the
    // template path passes the same citation check as AI synthesis.
    const collector = Object.values(report.collectors).find((c) => dim.name.includes(c.subnet.split(" ")[0]));
    const cite = collector?.evidence[0]?.id ? ` [${collector.evidence[0].id}]` : "";
    lines.push(`- ${dim.name}: ${dim.score === null ? "not scored" : `${dim.score}/100`} — ${dim.note}.${cite}`);
  }
  const missing = Object.values(report.collectors).filter((c) => c.status !== "ok");
  if (missing.length) {
    lines.push(`Missing sections (report degraded gracefully): ${missing.map((c) => `${c.subnet} (${c.reason ?? c.status})`).join("; ")}.`);
  }
  lines.push("Risks / to verify: AI synthesis pending an inference subnet key (SN28 SayGM free starting credit recommended); compute figures are market context from SN4, not this subnet's own costs.");
  return lines.join("\n");
}
