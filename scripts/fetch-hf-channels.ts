/**
 * Build a findmail import CSV from a public Hugging Face channel dataset.
 *
 *   npx tsx scripts/fetch-hf-channels.ts --target=5000
 *   npx tsx scripts/fetch-hf-channels.ts --target=5000 --dry-run
 *   npx tsx scripts/fetch-hf-channels.ts --target=20000 --countries=FR,BE,MA
 *
 * This is the *file* path: it writes a CSV whose headers are exactly what
 * `lib/csv.ts` recognises, for Import → CSV. When the goal is only to fill the
 * catalog, `scripts/ingest-hf-channels.ts` skips the file entirely and stores
 * through the harvest's own writer — one fewer round trip, and the same bar.
 *
 * Sampling, filtering and the rate-limit handling live in `hf-channels.ts`.
 */

import "../lib/load-env";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_CREATOR_SUBSCRIBERS, MIN_CREATOR_SUBSCRIBERS } from "../lib/constants";
import {
  HF_DATASET,
  argValue,
  hasContact,
  hasFlag,
  positiveInt,
  reportSample,
  sampleHfChannels,
  type ChannelLinks,
  type HfChannel,
} from "./hf-channels";

function appRoot(): string {
  const standalone = `${path.sep}.next${path.sep}standalone`;
  const cwd = path.resolve(process.cwd());
  const at = cwd.lastIndexOf(standalone);
  return at !== -1 ? cwd.slice(0, at) : cwd;
}

/** Escapes a value for CSV, leaving plain text untouched. */
function cell(value: string | number): string {
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const HEADERS = [
  "channel_id",
  "channel_name",
  "channel_url",
  "country",
  "subscriber_count",
  "website_url",
  "instagram_url",
  "twitter_url",
  "tiktok_url",
];

function toCsv(channels: HfChannel[]): string {
  const lines = [HEADERS.join(",")];
  for (const channel of channels) {
    const links: ChannelLinks = channel.links;
    lines.push(
      [
        cell(channel.channelId),
        cell(channel.title),
        cell(`https://www.youtube.com/channel/${channel.channelId}`),
        cell(channel.country),
        cell(channel.subscriberCount),
        cell(links.website),
        cell(links.instagram),
        cell(links.twitter),
        cell(links.tiktok),
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const target = positiveInt("--target", 5000);
  const maxPages = positiveInt("--max-pages", 900);
  const countries = argValue("--countries")?.split(",");
  const dryRun = hasFlag("--dry-run");

  console.log(
    `Band ${MIN_CREATOR_SUBSCRIBERS}–${MAX_CREATOR_SUBSCRIBERS} subscribers · target ${target}`,
  );
  console.log(`Source: ${HF_DATASET} (rows sampled by offset)`);

  const result = await sampleHfChannels({
    target,
    maxPages,
    concurrency: positiveInt("--concurrency", 1),
    gapMs: positiveInt("--gap-ms", 800),
    markets: countries,
    requireContact: hasFlag("--require-contact"),
    allowUnknownCountry: hasFlag("--allow-unknown-country"),
    onProgress: (state) => {
      console.log(`  … ${state.pages} pages · ${state.scanned} rows scanned · ${state.kept}/${target} kept`);
    },
  });

  // Channels with a declared site or social come first: a partial import then
  // keeps the rows the contact crawl can actually resolve.
  result.channels.sort((a, b) => Number(hasContact(b.links)) - Number(hasContact(a.links)));
  reportSample(result);

  if (dryRun) {
    console.log("Dry run: no file written.");
    return;
  }
  if (result.fatal && result.channels.length === 0) process.exit(1);

  const dir = path.join(appRoot(), "storage", "imports");
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const file = path.join(dir, `hf-channels-${stamp}-${result.channels.length}.csv`);
  await writeFile(file, toCsv(result.channels), "utf8");
  console.log(`Wrote ${file}`);
  console.log("Import it in Findmail → Import → CSV. Rows without a contact are crawled on import.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
