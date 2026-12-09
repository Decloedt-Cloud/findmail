import "../lib/load-env";
import { prisma } from "../lib/db";
import { classifyUrl, PLATFORM_HOSTS } from "../lib/email/website";

/**
 * Three different things hide behind "the stored website looks suspicious".
 *
 * The harvest now reads the About panel's Links section, the only place many
 * channels publish a site. That closed a real dead end and opened a smaller
 * hole: a link is not proof of ownership, so `Next Wave` (a music/events
 * channel) published the Casino de Paris ticket page and we stored
 * `billetterie@casinodeparis.fr` as that creator's contact.
 *
 * A first pass flagged 1,581 of 8,797 stored sites by URL shape and printed
 * "179 have a contact from that site". That number is not one bug. The hosts
 * split into classes that are knowable and one that is not:
 *
 *   platform   Etsy shop, Amazon storefront, Spotify artist page, PayPal.me, a
 *              link-in-bio. The creator's own presence on someone else's host.
 *              `classifyUrl` knows only `social` and `hub`, so every one of
 *              these was chosen as "the official website" — and then crawled,
 *              handed to the licensed provider as `etsy.com`, and used to mark
 *              `@etsy.com` addresses `isOnOfficialDomain`. Knowable from the
 *              host, and wrong on all three counts.
 *   affiliate  A `?ref=`/`?tag=` link: someone else's page by construction.
 *              Knowable from the query.
 *   deep-page  A long path or slug on an ordinary domain. A podcast page, a
 *              sales page, a paginated shop — or a venue's page about the
 *              creator. **Ownership cannot be decided from the URL**, because a
 *              page about the creator carries the creator's name whether they
 *              own the host or not. Reported as one bucket, never as a verdict.
 *
 * So this script does not claim a "third-party" total. It counts the two
 * knowable classes, reports the unknown one as unknown, and prints examples.
 *
 * Usage: npx tsx scripts/website-provenance-audit.ts
 *        npx tsx scripts/website-provenance-audit.ts --examples=6
 *
 * Read-only: no request, no write.
 */

/**
 * `PLATFORM_HOSTS` now lives in `lib/email/website.ts`, beside the social and
 * hub lists it belongs with, and `classifyUrl` returns `platform` for it. This
 * script reuses it instead of keeping a second copy: the class it describes was
 * measured here first, and the product now acts on it.
 */

/** Query keys that only appear when the link is someone else's, with a cut. */
const AFFILIATE_KEYS = new Set(["ref", "ref_", "aff", "aff_id", "affiliate", "tag", "partner", "via", "clickid"]);

/**
 * Raccourcisseurs : un pointeur, pas un site.
 *
 * Rien ne les traitait, donc ils finissaient stockés comme
 * `officialWebsiteUrl` — le crawl suivait bien la redirection, mais
 * `isSameSite` comparait l'adresse trouvée au domaine du raccourcisseur, ce qui
 * déclassait un contact réel en `LOW`, et le fournisseur licencié était
 * interrogé sur `bit.ly`. Le produit les connaît maintenant
 * (`SHORTENER_HOSTS`, `isShortenerHost`) et compare au site d'arrivée.
 *
 * Le bucket reste dans l'audit pour vérifier que la correction tient : la
 * colonne « sur ce domaine » doit y rester proche de zéro, et « un contact »
 * montre combien de contacts réels étaient déclassés.
 */

type Bucket = "root" | "shortener" | "email-domain" | "platform" | "affiliate" | "deep-page";

const ORDER: Bucket[] = ["root", "shortener", "email-domain", "platform", "deep-page", "affiliate"];

function flag(name: string): number | null {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (!raw) return null;
  const parsed = Number(raw.slice(name.length + 3));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function hostMatches(host: string, suffixes: string[]): boolean {
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^www\./, "").toLowerCase();
}

function domainOf(email: string): string {
  return (email.split("@")[1] ?? "").replace(/^www\./, "").toLowerCase();
}

function isAffiliate(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (AFFILIATE_KEYS.has(key.toLowerCase())) return true;
  }
  return false;
}

/** An inner page rather than a root: long slug, three-plus segments, a date. */
function isDeepPage(url: URL): boolean {
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length >= 3) return true;
  if (segments.some((segment) => segment.length >= 24)) return true;
  if (/\/(?:19|20)\d{2}(?:[/-]|$)/.test(url.pathname)) return true;
  /* A segment that sells or lists: a venue's event page, a product page. Two
     segments only, and the name alone is short, so length would miss it —
     `bobino.fr/event-pro/anne-roumanoff` is the case that taught us. */
  if (
    segments.some((segment) =>
      /^(billetterie|tickets?|boutique|shops?|products?|produits?|panier|cart|checkout|evenements?|events?|event-pro|agenda|reservation|booking|dp)$/i.test(
        segment,
      ),
    )
  ) {
    return true;
  }
  /* A query string alone says nothing: `?page=2` is our own crawl wandering.
     Share and tracking params were already caught as affiliate or platform. */
  return false;
}

async function main() {
  const examples = flag("examples") ?? 4;
  const hostLimit = flag("hosts");

  const rows = await prisma.creator.findMany({
    where: { officialWebsiteUrl: { not: null } },
    select: { id: true, channelName: true, officialWebsiteUrl: true },
  });

  type Entry = { id: string; title: string; url: URL; bucket: Bucket };
  const entries: Entry[] = [];
  let unreadable = 0;

  for (const row of rows) {
    let url: URL;
    try {
      url = new URL(row.officialWebsiteUrl ?? "");
    } catch {
      unreadable += 1;
      continue;
    }
    const host = hostOf(url);
    /* `classifyUrl` owns the social/hub knowledge; if it ever says so for a
       stored website, the product has drifted and it is worth seeing. */
    const kind = classifyUrl(url.toString());
    let bucket: Bucket;
    if (kind === "platform") bucket = "platform";
    else if (kind === "shortener") bucket = "shortener";
    /* A mail provider stored as the creator's site: the address was read as a
       bare domain, and every contact on it then looked "on the official domain". */
    else if (kind === "email") bucket = "email-domain";
    else if (kind !== "website") bucket = "platform";
    else if (hostMatches(host, PLATFORM_HOSTS)) bucket = "platform";
    else if (isAffiliate(url)) bucket = "affiliate";
    else if (isDeepPage(url)) bucket = "deep-page";
    else bucket = "root";
    entries.push({ id: row.id, title: row.channelName, url, bucket });
  }

  /* One query for every creator's contacts, attributed per bucket afterwards.
     `onDomain` is the product's own test: the address sits on the host we
     chose, so what it means follows the host's class. Root rows are included so
     the table can compare classes — before this they were never queried, and
     the root line read "0 contacts", which said nothing about the sites and
     everything about the query. */
  const emails = entries.length
    ? await prisma.emailContact.findMany({
        where: {
          creatorId: { in: entries.map((entry) => entry.id) },
          verificationStatus: { notIn: ["INVALID", "NOT_FOUND"] },
        },
        select: { creatorId: true, emailAddress: true },
      })
    : [];
  const addressesByCreator = new Map<string, string[]>();
  for (const email of emails) {
    const list = addressesByCreator.get(email.creatorId) ?? [];
    list.push(email.emailAddress);
    addressesByCreator.set(email.creatorId, list);
  }

  const totals = new Map<Bucket, number>();
  const onDomain = new Map<Bucket, number>();
  const withContact = new Map<Bucket, number>();
  const hostsByBucket = new Map<Bucket, Map<string, number>>();
  for (const entry of entries) {
    totals.set(entry.bucket, (totals.get(entry.bucket) ?? 0) + 1);
    const host = hostOf(entry.url);
    const hosts = hostsByBucket.get(entry.bucket) ?? new Map<string, number>();
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
    hostsByBucket.set(entry.bucket, hosts);
    const addresses = addressesByCreator.get(entry.id) ?? [];
    if (addresses.length > 0) withContact.set(entry.bucket, (withContact.get(entry.bucket) ?? 0) + 1);
    const hit = addresses.some((address) => {
      const domain = domainOf(address);
      return domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`);
    });
    if (hit) onDomain.set(entry.bucket, (onDomain.get(entry.bucket) ?? 0) + 1);
  }

  const total = entries.length;
  console.log(`créateurs avec un site officiel : ${total}`);
  if (unreadable > 0) console.log(`  URL illisible                 : ${unreadable}`);
  console.log("");
  console.log("  bucket        nombre    part   un contact   sur ce domaine");
  for (const bucket of ORDER) {
    const count = totals.get(bucket) ?? 0;
    if (count === 0) continue;
    const share = total > 0 ? ((count / total) * 100).toFixed(1) : "0.0";
    console.log(
      `  ${bucket.padEnd(12)} ${String(count).padStart(6)}  ${share.padStart(5)}%   ${String(withContact.get(bucket) ?? 0).padStart(10)}   ${String(onDomain.get(bucket) ?? 0).padStart(13)}`,
    );
  }

  console.log("");
  console.log("  ce que chaque contact vaut vraiment");
  console.log(`    plateforme → boîte de la plateforme, pas du créateur : ${onDomain.get("platform") ?? 0}`);
  console.log(`    affilé     → adresse d'un tiers, par construction     : ${onDomain.get("affiliate") ?? 0}`);
  console.log(`    page profonde → propriétaire indécidable depuis l'URL : ${onDomain.get("deep-page") ?? 0}`);
  console.log(`    raccourcisseur → contact réel déclassé LOW            : ${withContact.get("shortener") ?? 0}`);
  console.log("    (le raccourcisseur n'a jamais de contact sur son domaine :");
  console.log("     « sur ce domaine » y reste à 0, c'est le déclassement qu'on compte)");

  console.log("");
  console.log("— exemples —");
  for (const bucket of ["platform", "affiliate", "deep-page", "shortener"] as const) {
    const sample = entries.filter((entry) => entry.bucket === bucket).slice(0, examples);
    if (sample.length === 0) continue;
    console.log(`\n  ${bucket}`);
    for (const entry of sample) {
      console.log(`    ${entry.title.slice(0, 28).padEnd(28)} | ${entry.url.toString().slice(0, 100)}`);
    }
  }

  /* Which hosts make up a class. Six examples cannot settle whether a host is
     a platform or a real site; the counts can. */
  if (hostLimit) {
    console.log("");
    console.log(`— ${hostLimit} hôte(s) le(s) plus fréquent(s) par bucket —`);
    for (const bucket of ORDER) {
      const hosts = hostsByBucket.get(bucket);
      if (!hosts) continue;
      const top = [...hosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, hostLimit);
      console.log(`\n  ${bucket}`);
      for (const [host, count] of top) console.log(`    ${String(count).padStart(5)}  ${host}`);
    }
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
