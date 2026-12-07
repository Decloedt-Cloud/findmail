/**
 * CLI surface of the Hugging Face sampler.
 *
 * The sampler itself lives in `lib/hf/sample.ts`, so the `INGEST_HF_CHANNELS`
 * job and this script read the dataset the same way. What stays here is the
 * argv parsing: only a script should read `process.argv`.
 */

import type { SampleResult } from "@/lib/hf/sample";

export {
  HF_DATASET,
  hasContact,
  sampleHfChannels,
  sampleMarkets,
  type ChannelLinks,
  type HfChannel,
  type SampleOptions,
  type SampleResult,
} from "@/lib/hf/sample";

export function argValue(flag: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  return hit ? hit.slice(flag.length + 1) : null;
}

export function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

export function positiveInt(flag: string, fallback: number): number {
  const raw = argValue(flag);
  if (raw == null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return Math.floor(n);
}

export function reportSample(result: SampleResult) {
  console.log(
    `Scanned ${result.scanned} rows over ${result.pages} pages · kept ${result.channels.length} · ${result.failures} page failures`,
  );
  if (result.fatal) console.error(result.fatal);
  if (result.channels.length < result.target) {
    console.warn(
      `Only ${result.channels.length} of ${result.target} reached. Raise --max-pages or widen --countries.`,
    );
  }
}
