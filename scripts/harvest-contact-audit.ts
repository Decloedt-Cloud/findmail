import "../lib/load-env";
import { hasUsableContact, probeContact, usableEmailOf } from "../lib/creators/contact-probe";
import { extractEmailsFromText } from "../lib/email/extract";
import { metadataText } from "../lib/email/discovery";
import { extractUrls } from "../lib/email/website";
import { createCallPacer } from "../lib/jobs/harvest-pace";
import { createInvidiousClient, invidiousInstance } from "../lib/youtube/invidious";

/**
 * Where a harvested channel dies in the contact step.
 *
 * The harvest drops a channel as `no-contact` when the crawl finds neither an
 * address nor a social profile. That single counter hides four different causes,
 * and each one needs a different fix:
 *
 *   description-empty   the channel published no description at all
 *   no-link             a description, but nothing the crawler can follow — the
 *                       paragraph is the only text, and it holds no URL, no
 *                       address, no profile. No crawl can rescue this one.
 *   crawl-no-email      a link to follow, and the crawl (or robots.txt) returned
 *                       no address. The `notes` line names the step.
 *   rejected            an address was found but `assessEmail` refuses it
 *                       (placeholder, invalid syntax).
 *
 * The distinction decides the work: `no-link` is a discovery problem (read the
 * About tab's links, accept a bare "@handle"), `crawl-no-email` is a crawl
 * problem (robots.txt, a WAF, a timeout), and `rejected` is a filter problem.
 *
 * Usage: npx tsx scripts/harvest-contact-audit.ts --ids=UC...,UC...
 *        npx tsx scripts/harvest-contact-audit.ts --ids=... --country=FR
 *
 * Read-only: nothing is written. One YouTube request per channel, plus whatever
 * the crawl makes.
 */

const CALL_GAP_MS = 250;

function flag(name: string): string | null {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  return raw ? raw.slice(name.length + 3) : null;
}

function ids(): string[] {
  const raw = flag("ids") ?? "";
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

type Verdict = "kept" | "description-empty" | "no-link" | "crawl-no-email" | "rejected" | "no-channel";

function classify(
  outcome: Awaited<ReturnType<typeof probeContact>>,
  metadata: string,
  channelFound: boolean,
): Verdict {
  if (!channelFound) return "no-channel";
  if (hasUsableContact(outcome)) return "kept";
  if (!metadata.trim()) return "description-empty";
  const links = extractUrls(metadata);
  if (links.length === 0 && extractEmailsFromText(metadata).length === 0) return "no-link";
  if (outcome.emails.length > 0 && !usableEmailOf(outcome.emails)) return "rejected";
  return "crawl-no-email";
}

async function main() {
  const wanted = ids();
  if (wanted.length === 0) {
    console.error("Pass --ids=UC....,UC.... (the `channelId` of the dropped candidates).");
    process.exitCode = 1;
    return;
  }
  const country = (flag("country") ?? "FR").toUpperCase();
  const origin = invidiousInstance(process.env.INVIDIOUS_INSTANCE);
  if (!origin) {
    console.error("INVIDIOUS_INSTANCE is missing in .env.");
    process.exitCode = 1;
    return;
  }
  const client = createInvidiousClient(origin, createCallPacer(fetch, CALL_GAP_MS));
  const tally = new Map<Verdict, number>();

  for (const id of wanted) {
    let channel: Awaited<ReturnType<typeof client.listChannels>>[number] | null = null;
    try {
      [channel] = await client.listChannels([id]);
    } catch (error) {
      console.log(`${id} | lecture du canal échouée : ${error instanceof Error ? error.message.slice(0, 80) : "?"}`);
      continue;
    }
    if (!channel) {
      tally.set("no-channel", (tally.get("no-channel") ?? 0) + 1);
      console.log(`${id} | introuvable`);
      continue;
    }

    const description = channel.description ?? "";
    const links = channel.links ?? [];
    const metadata = metadataText(description, links);
    let outcome: Awaited<ReturnType<typeof probeContact>>;
    try {
      outcome = await probeContact({
        description: description || null,
        channelUrl: `https://www.youtube.com/channel/${channel.id}`,
        channelName: channel.title,
        links,
      });
    } catch (error) {
      console.log(`${channel.title.slice(0, 30).padEnd(30)} | crawl jeté : ${error instanceof Error ? error.message.slice(0, 80) : "?"}`);
      continue;
    }

    const verdict = classify(outcome, metadata, true);
    tally.set(verdict, (tally.get(verdict) ?? 0) + 1);
    const socials = [outcome.socials.instagram, outcome.socials.twitter, outcome.socials.tiktok].filter(Boolean);

    console.log("");
    console.log(`${channel.title.slice(0, 40)} | ${channel.subscriberCount ?? "?"} abonnés | ${country}`);
    console.log(`   verdict     : ${verdict}`);
    console.log(`   description : ${description.length} caractères`);
    console.log(`   liens About : ${links.length === 0 ? "aucun" : links.join(" ").slice(0, 200)}`);
    console.log(`   site choisi : ${outcome.website.officialWebsiteUrl ?? "aucun"} (${outcome.website.websiteStatus})`);
    console.log(`   emails      : ${outcome.emails.length === 0 ? "aucun" : outcome.emails.slice(0, 3).map((e) => e.emailAddress).join(" ")}`);
    console.log(`   sociaux     : ${socials.length === 0 ? "aucun" : socials.join(" ")}`);
    if (outcome.notes.length > 0) console.log(`   notes       : ${outcome.notes.slice(0, 4).join(" | ").slice(0, 300)}`);
  }

  console.log("\n— répartition —");
  for (const [verdict, count] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`${String(count).padStart(3)}  ${verdict}`);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
