import "../lib/load-env";
import { prisma } from "../lib/db";

/**
 * How many stored creators point at a website that is probably not theirs.
 *
 * The harvest now reads the About panel's Links section, which is the only place
 * many channels publish a site. That fixed a real dead end — a channel whose
 * description is one sentence of prose and whose Links carry `em-lyon.com` was
 * dropped as unreachable. It also widened a hole: a channel can link to a third
 * party. `Next Wave` (a music/events channel) publishes one link, the Casino de
 * Paris ticket page, and the crawl returned `billetterie@casinodeparis.fr` — the
 * venue's box office, stored as that creator's contact.
 *
 * A link is not proof of ownership, and this measures the size of that class
 * before any guard is written. Each signal below is independent; a real channel
 * website is usually a root or one short path segment.
 *
 * Usage: npx tsx scripts/website-provenance-audit.ts
 *        npx tsx scripts/website-provenance-audit.ts --examples=20
 *
 * Read-only: no request, no write.
 */

const SIGNALS = {
  /** A query string: a search, a filter, a tracking link. */
  query: (url: URL) => url.search.length > 1,
  /** A segment of 24+ characters is a page title, not a site. */
  "long-slug": (url: URL) =>
    url.pathname
      .split("/")
      .filter(Boolean)
      .some((segment) => segment.length >= 24),
  /** A year in the path: an event edition, a dated article. */
  date: (url: URL) => /\/(?:19|20)\d{2}(?:[/-]|$)/.test(url.pathname) || /\d{4}-\d{2}-\d{2}/.test(url.pathname),
  /** Ticketing and shop paths: the page sells something, it is not the home. */
  commerce: (url: URL) =>
    /\b(billetterie|tickets?|boutique|shop|panier|cart|checkout|evenements?|events?|agenda|reservation|booking)\b/i.test(
      url.pathname,
    ),
  /** Three segments or more: a deep page. */
  deep: (url: URL) => url.pathname.split("/").filter(Boolean).length >= 3,
} as const;

type Signal = keyof typeof SIGNALS;

function flag(name: string): number | null {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (!raw) return null;
  const parsed = Number(raw.slice(name.length + 3));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^www\./, "").toLowerCase();
}

function domainOf(email: string): string {
  return (email.split("@")[1] ?? "").replace(/^www\./, "").toLowerCase();
}

/** The first signal a URL trips, in the order a person would read them. */
function firstSignal(url: URL): Signal | null {
  for (const [name, test] of Object.entries(SIGNALS) as Array<[Signal, (url: URL) => boolean]>) {
    if (test(url)) return name;
  }
  return null;
}

async function main() {
  const examples = flag("examples") ?? 15;

  const rows = await prisma.creator.findMany({
    where: { officialWebsiteUrl: { not: null } },
    select: { id: true, channelName: true, officialWebsiteUrl: true, discoverySource: true },
  });

  const tally = new Map<Signal | "root", number>();
  const suspicious: Array<{ id: string; title: string; url: string; signal: Signal }> = [];
  let unreadable = 0;

  for (const row of rows) {
    const raw = row.officialWebsiteUrl ?? "";
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      unreadable += 1;
      continue;
    }
    const signal = firstSignal(url);
    if (signal) {
      tally.set(signal, (tally.get(signal) ?? 0) + 1);
      suspicious.push({ id: row.id, title: row.channelName, url: url.toString(), signal });
    } else {
      tally.set("root", (tally.get("root") ?? 0) + 1);
    }
  }

  console.log(`créateurs avec un site officiel : ${rows.length}`);
  if (unreadable > 0) console.log(`  URL illisible                 : ${unreadable}`);
  console.log("");

  const order: Array<Signal | "root"> = ["root", "deep", "long-slug", "commerce", "date", "query"];
  for (const name of order) {
    const count = tally.get(name) ?? 0;
    if (count === 0) continue;
    const share = rows.length > 0 ? ((count / rows.length) * 100).toFixed(1) : "0.0";
    console.log(`${String(count).padStart(6)}  ${share.padStart(5)}%  ${name}`);
  }

  /* The question that matters: does the stored contact belong to the site we
     crawled, or to someone else? An email whose domain is the site's own host
     was harvested from that site — if the site is a third party's page, so is
     the address. */
  if (suspicious.length > 0) {
    const ids = suspicious.map((row) => row.id);
    const emails = await prisma.emailContact.findMany({
      where: { creatorId: { in: ids }, verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] } },
      select: { creatorId: true, emailAddress: true },
    });
    const byCreator = new Map<string, string[]>();
    for (const email of emails) {
      const list = byCreator.get(email.creatorId) ?? [];
      list.push(email.emailAddress);
      byCreator.set(email.creatorId, list);
    }
    let onSite = 0;
    for (const row of suspicious) {
      let host: string;
      try {
        host = hostOf(new URL(row.url));
      } catch {
        continue;
      }
      const hit = (byCreator.get(row.id) ?? []).some((address) => {
        const domain = domainOf(address);
        return domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`);
      });
      if (hit) onSite += 1;
    }
    console.log("");
    console.log(`  dont le contact vient de ce site : ${onSite} / ${suspicious.length}`);
    console.log("  (ces créateurs portent l'adresse d'un site qui n'est pas forcément le leur)");
  }

  console.log("");
  console.log(`— ${Math.min(examples, suspicious.length)} exemple(s) —`);
  for (const row of suspicious.slice(0, examples)) {
    console.log(`${row.signal.padEnd(9)} | ${row.title.slice(0, 30).padEnd(30)} | ${row.url.slice(0, 110)}`);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
