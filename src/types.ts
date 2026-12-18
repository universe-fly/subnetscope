export type CollectorStatus = "ok" | "missing" | "error";

export interface Evidence {
  /** Deterministic per-report ID (E1, E2, …) assigned in collector order;
   *  synthesis citations reference these and are verified against them. */
  id?: string;
  label: string;
  value: string;
  source: string; // subnet + endpoint the value came from
  url?: string; // link to the source docs/endpoint, when one exists
}

export interface CollectorResult<T> {
  subnet: string; // e.g. "SN19 Blockmachine"
  status: CollectorStatus;
  /** Why the section is missing/errored; shown in the report. */
  reason?: string;
  /** How to enable/fix a missing or errored section; shown in the report. */
  hint?: string;
  latencyMs?: number;
  fetchedAt: string; // ISO timestamp
  data?: T;
  evidence: Evidence[];
  /** Set when live collection failed and data was served from an archived
   *  snapshot instead (SN13 timeout fallback). Never presented as live. */
  fallback?: {
    kind: "cached-snapshot";
    /** When the cached data was originally fetched (ISO). */
    snapshotAt: string;
    snapshotKey?: string;
    source: "hippius-s3" | "local";
    /** Why live collection failed, e.g. the gRPC timeout message. */
    liveError: string;
    /** When set, the cached data is shown but excluded from scoring
     *  (e.g. archived before the relevance filter existed, so its
     *  counts include trade-alert bots). Value explains why. */
    scoreExcluded?: string;
  };
}

export interface Citation {
  /** Citation text as written in the synthesis, without brackets. */
  raw: string;
  status: "verified" | "unverified";
  /** Matched evidence ID (E1, E2, …) when verified. */
  evidenceId?: string;
  label?: string;
  source?: string;
  url?: string;
}

export interface CitationCheck {
  verified: number;
  total: number;
  citations: Citation[];
}

export interface Sn19Data {
  peers: number;
  isSyncing: boolean;
  evmBlockNumber: number | null;
  /** subnetInfo_getSubnetInfo returned SCALE bytes for this netuid. */
  subnetInfoBytes: number | null;
}

export interface Sn4Sku {
  name: string;
  displayName: string;
  gpuModel: string;
  gpuCount: number;
  costPerHour: number;
  available: number;
}

export interface Sn4Data {
  totalSkus: number;
  availableSkus: number;
  cheapestAvailable: Sn4Sku | null;
  flagship: Sn4Sku[]; // top available SKUs by price
  medianCostPerHour: number | null;
}

export interface Sn13Data {
  postCount: number;
  samplePosts: { title: string; url?: string }[];
}

export interface Sn75Data {
  hubReachable: boolean;
  archiveMode: "s3" | "local" | "none";
  snapshotPath?: string;
  /** Hippius S3 object URL when the snapshot uploaded (archiveMode=s3). */
  snapshotUrl?: string;
  snapshotEtag?: string;
  /** Why the snapshot fell back to local disk, when it did. */
  archiveReason?: string;
}

export interface ScoreDimension {
  name: string;
  score: number | null; // 0-100, null when inputs are missing
  note: string;
}

export interface SnapshotMetric {
  label: string;
  current: number | null;
  previous: number | null;
  delta: number | null; // current - previous, null when either side missing
  unit: string;
}

export interface SnapshotComparison {
  status: "ok" | "none";
  source?: "hippius-s3" | "local";
  snapshotKey?: string;
  previousAt?: string;
  note: string;
  metrics: SnapshotMetric[];
}

export interface Report {
  netuid: number;
  /** On-chain subnet name from the SN19 identity index, if known. */
  subnetName: string | null;
  generatedAt: string;
  collectors: {
    sn19: CollectorResult<Sn19Data>;
    sn4: CollectorResult<Sn4Data>;
    sn13: CollectorResult<Sn13Data>;
    sn75: CollectorResult<Sn75Data>;
  };
  scorecard: ScoreDimension[];
  overallScore: number | null;
  snapshotComparison?: SnapshotComparison;
  synthesis: {
    mode: "sn28-saygm" | "sn64-chutes" | "sn53-engy" | "template-fallback";
    /** Where the assessment came from: subnet + endpoint + model, or why it fell back. */
    source: string;
    model?: string;
    text: string;
    /** Deterministic check of every citation in `text` against this
     *  report's evidence list (see src/citations.ts). */
    citationCheck?: CitationCheck;
  };
}
