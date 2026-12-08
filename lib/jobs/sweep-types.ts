import type { JobStatus, JobType } from "@prisma/client";

/**
 * Who reads the catalog source, and for how long.
 *
 * The two lists are not interchangeable. The harvest is a background sweep that
 * holds the source for hours; a Discover search and an ICP match are a person's
 * job and answer in minutes. The Hugging Face ingest steps aside for the first
 * and waits out the second (see `hf-ingest.ts`), because ending a run there
 * would cost the 30-minute minimum gap for a job that lasts three.
 */
export const HARVEST_SWEEP_TYPES: JobType[] = ["HARVEST_ICP_CHANNELS"];
export const USER_SWEEP_TYPES: JobType[] = ["DISCOVER_CREATORS", "MATCH_ICP_CHANNELS"];

/** A job in either of these is still to be done, or being done right now. */
export const SWEEP_OPEN_STATUSES: JobStatus[] = ["QUEUED", "RUNNING"];
