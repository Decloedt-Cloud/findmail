import "../lib/load-env";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/db";
import { readRecentPublicVideos } from "../lib/icp/domain-types";
import { marketSearchLanguages } from "../lib/youtube/market-aliases";
import { languageFromTitle } from "../lib/youtube/spoken-language";
import { HARVEST_COUNTRY_TITLES, HARVEST_LANGUAGE_TEXTS } from "../lib/creators/harvest-country";

/**
 * How much of the catalog the title reader cannot place in a language.
 *
 * The question this answers is not "how many titles are unreadable" — a title
 * like "iPhone 16" is unreadable and that costs nothing. It is "how many channels
 * give no language at all to the harvest", because `resolveHarvestCountry` needs
 * `HARVEST_LANGUAGE_TEXTS` titles agreeing before it accepts a channel whose
 * About tab declares no country. A channel below that bar is invisible to the
 * fallback, whatever the reason.
 *
 * Usage: npx tsx scripts/language-null-audit.ts
 *        npx tsx scripts/language-null-audit.ts --limit=5000
 *        npx tsx scripts/language-null-audit.ts --market=FR
 *
 * Read-only: nothing is written, no YouTube request is made.
 */
const BATCH = 500;

function flag(name: string): string | null {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return raw ? raw.slice(name.length + 3) : null;
}

function takeLimit(): number {
  const parsed = Number(flag("limit") ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

/** The vote `resolveHarvestCountry` takes: titles only, one code winning twice. */
function titleVotes(titles: string[]): Map<string, number> {
  const votes = new Map<string, number>();
  for (const title of titles) {
    const code = languageFromTitle(title);
    if (!code) continue;
    votes.set(code, (votes.get(code) ?? 0) + 1);
  }
  return votes;
}

function topVote(votes: Map<string, number>): { code: string; count: number } | null {
  let best: { code: string; count: number } | null = null;
  for (const [code, count] of votes) {
    if (!best || count > best.count) best = { code, count };
  }
  return best;
}

type Tally = {
  channels: number;
  titles: number;
  nullTitles: number;
  /** No code reached the bar: the harvest fallback sees nothing. */
  unreadable: number;
  /** A code reached the bar, but not one this market publishes in. */
  offMarket: number;
  /** A code reached the bar and it is the market's. */
  onMarket: number;
  /** Stored `language` and the titles disagree — a stale or wrong read. */
  disagrees: number;
  noMarket: number;
};

function emptyTally(): Tally {
  return { channels: 0, titles: 0, nullTitles: 0, unreadable: 0, offMarket: 0, onMarket: 0, disagrees: 0, noMarket: 0 };
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "  -  " : `${((part / whole) * 100).toFixed(1).padStart(5)}%`;
}

type AuditRow = {
  id: string;
  channelName: string;
  country: string | null;
  language: string | null;
  recentPublicVideos: unknown;
};

async function main() {
  const limit = takeLimit();
  const onlyMarket = (flag("market") ?? "").trim().toUpperCase();

  const total = emptyTally();
  const byMarket = new Map<string, Tally>();
  const languageCodes = new Map<string, number>();
  const offMarketExamples: string[] = [];
  const unreadableExamples: string[] = [];
  const disagreementExamples: string[] = [];

  let cursor: string | null = null;
  let seen = 0;
  let stopped = false;
  let rows: AuditRow[] = [];

  while (!stopped) {
    rows = await prisma.creator.findMany({
      where: {
        recentPublicVideos: { not: Prisma.DbNull },
        ...(onlyMarket ? { country: onlyMarket } : {}),
      },
      select: {
        id: true,
        channelName: true,
        country: true,
        language: true,
        recentPublicVideos: true,
      },
      orderBy: { id: "asc" },
      take: BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (rows.length === 0) break;

    for (const row of rows) {
      seen += 1;
      if (limit && seen > limit) { stopped = true; break; }

      const titles = readRecentPublicVideos(row.recentPublicVideos)
        .slice(0, HARVEST_COUNTRY_TITLES)
        .map((video) => video.title)
        .filter(Boolean);
      if (titles.length === 0) continue;

      const market = (row.country ?? "").trim().toUpperCase();
      const wanted = marketSearchLanguages(market);
      const tally = market ? (byMarket.get(market) ?? emptyTally()) : null;

      const votes = titleVotes(titles);
      const best = topVote(votes);
      const nullTitles = titles.filter((title) => languageFromTitle(title) === null).length;

      for (const [code, count] of votes) languageCodes.set(code, (languageCodes.get(code) ?? 0) + count);

      const passes = best !== null && best.count >= HARVEST_LANGUAGE_TEXTS;
      let bucket: "unreadable" | "offMarket" | "onMarket";
      if (!passes) bucket = "unreadable";
      else if (wanted.length > 0 && !wanted.includes(best!.code)) bucket = "offMarket";
      else bucket = "onMarket";

      const stored = (row.language ?? "").split(",").map((code) => code.trim()).filter(Boolean);
      const disagrees = passes && wanted.length > 0 && wanted.includes(best!.code) && !stored.includes(best!.code);

      for (const target of [total, tally]) {
        if (!target) continue;
        target.channels += 1;
        target.titles += titles.length;
        target.nullTitles += nullTitles;
        target[bucket] += 1;
        if (disagrees) target.disagrees += 1;
        if (wanted.length === 0) target.noMarket += 1;
      }

      if (bucket === "offMarket" && offMarketExamples.length < 12) {
        offMarketExamples.push(`${row.channelName} [${market || "?"}] titles=${best!.code} stored=${row.language ?? "null"}`);
      }
      if (bucket === "unreadable" && unreadableExamples.length < 15) {
        unreadableExamples.push(`${row.channelName} [${market || "?"}] ${titles[0]?.slice(0, 70) ?? ""}`);
      }
      if (disagrees && disagreementExamples.length < 12) {
        disagreementExamples.push(`${row.channelName} [${market}] titles=${best!.code} stored=${row.language ?? "null"}`);
      }
    }

    cursor = rows[rows.length - 1]!.id;
    if (rows.length < BATCH) break;
  }

  if (total.channels === 0) {
    console.log("No creator with stored videos. Nothing to measure.");
    return;
  }

  console.log(`\nchannels measured      ${total.channels}`);
  console.log(`titles read            ${total.titles}  (${(total.titles / total.channels).toFixed(1)} per channel)`);
  console.log(`titles unreadable      ${total.nullTitles}  ${percent(total.nullTitles, total.titles)}`);
  console.log("");
  console.log(`no language at all     ${total.unreadable}  ${percent(total.unreadable, total.channels)}   <- invisible to the harvest fallback`);
  console.log(`wrong language         ${total.offMarket}  ${percent(total.offMarket, total.channels)}   <- reads, but not this market`);
  console.log(`market language        ${total.onMarket}  ${percent(total.onMarket, total.channels)}   <- the fallback can accept it`);
  console.log(`  of which stored != read  ${total.disagrees}   <- a stale or wrong \`language\` row`);

  if (byMarket.size > 0) {
    const rowsOut = [...byMarket.entries()]
      .filter(([, tally]) => tally.channels > 0)
      .sort((a, b) => b[1].channels - a[1].channels)
      .slice(0, 16);
    console.log("\nmarket  channels   none   wrong    ok   stale");
    for (const [market, tally] of rowsOut) {
      console.log(
        `${market.padEnd(6)}  ${String(tally.channels).padStart(8)}  ${percent(tally.unreadable, tally.channels)}  ${percent(tally.offMarket, tally.channels)}  ${percent(tally.onMarket, tally.channels)}  ${String(tally.disagrees).padStart(6)}`,
      );
    }
  }

  const codes = [...languageCodes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  console.log(`\nread codes: ${codes.map(([code, count]) => `${code} ${count}`).join("  ")}`);

  if (unreadableExamples.length > 0) {
    console.log("\n--- unreadable channels (first read title) ---");
    for (const line of unreadableExamples) console.log(`  ${line}`);
  }
  if (offMarketExamples.length > 0) {
    console.log("\n--- read, but not the market's language (a real rejection, or a misread) ---");
    for (const line of offMarketExamples) console.log(`  ${line}`);
  }
  if (disagreementExamples.length > 0) {
    console.log("\n--- stored language differs from the titles (stale read) ---");
    for (const line of disagreementExamples) console.log(`  ${line}`);
  }
  console.log("");
}

main()
  .catch((error) => {
    console.error("Audit failed:", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
