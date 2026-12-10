import "../lib/load-env";
import { fetchPublicPage, fetchPublicText } from "../lib/email/crawl";
import type { PageFetchResult } from "../lib/email/discovery";
import { pageTitle } from "../lib/email/extract";
import { parseRobots, pathAllowedByRobots } from "../lib/robots";
import { classifyUrl } from "../lib/email/website";

/**
 * Show what a URL actually does, hop by hop.
 *
 * Exists because a reconciliation run reported eight unrelated short links
 * landing on one page, and nothing in the output could tell whether that page
 * was their real destination or an interception on the way. The redirect chain
 * is the evidence: if the first hop already points somewhere unexpected, the
 * shortener (or the network in front of it) decided; if the chain walks through
 * trackers, the destination was reached honestly.
 *
 * Usage:
 *   npm run probe:site -- https://bit.ly/3abcXYZ https://goo.gl/h0rJmf
 */

function detail(result: PageFetchResult) {
  return result.ok ? `status ${result.status}` : result.error;
}

function robotsAllowed(url: string, rules: ReturnType<typeof parseRobots>) {
  try {
    return pathAllowedByRobots(new URL(url).pathname || "/", rules);
  } catch {
    return false;
  }
}

async function main() {
  const urls = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  if (urls.length === 0) {
    console.log("usage: probe:site -- <url> [url...]");
    return;
  }

  for (const url of urls) {
    let origin = "";
    try {
      origin = new URL(url).origin;
    } catch {
      console.log(`\n${url}\n  invalid URL`);
      continue;
    }

    const robots = await fetchPublicText(`${origin}/robots.txt`);
    const rules =
      robots.ok && robots.status < 400 ? parseRobots(robots.body, "WayoAdsCreatorEmailFinder") : null;

    const page = await fetchPublicPage(url);
    console.log(`\n${url}`);
    if (rules) {
      console.log(`  robots.txt ${detail(robots)} · homepage allowed: ${robotsAllowed(url, rules)}`);
    } else {
      console.log(`  robots.txt unreadable (${detail(robots)}) — the crawler would stop here`);
    }

    if (!page.ok) {
      console.log(`  fetch failed: ${page.error}`);
      continue;
    }

    for (const [index, hop] of (page.chain ?? [page.url]).entries()) {
      console.log(`  ${index === 0 ? "start" : `hop ${index}`}  ${hop}`);
    }
    console.log(`  landed ${page.status} · ${page.url}`);
    console.log(`  title  ${pageTitle(page.body) ?? "(no title)"}`);
    console.log(`  kind   ${classifyUrl(page.url)}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "probe failed");
  process.exitCode = 1;
});
