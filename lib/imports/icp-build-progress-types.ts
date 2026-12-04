export type IcpBuildPhase = "starting" | "search" | "enrich" | "write" | "queue" | "done";

export type IcpBuildProgress = {
  status: "running" | "queued" | "ready" | "empty" | "failed";
  phase: IcpBuildPhase;
  source: string;
  startedAt: string;
  updatedAt: string;
  message?: string;
  search?: {
    queriesDone: number;
    queriesTotal: number;
    candidates: number;
  };
  enrich?: {
    done: number;
    total: number;
    inCsv: number;
    outOfBand: number;
    missingCountry: number;
    /** Dropped at build: no public email and no social profile to reach them. */
    noContact?: number;
    errors: number;
    pct: number;
  };
  queued?: {
    rowCount: number;
    processingJobId: string;
  };
  rowCount?: number;
};
