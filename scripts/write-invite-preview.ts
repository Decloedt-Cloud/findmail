import { writeFileSync } from "node:fs";
import { creatorInviteEmail, type InviteLocale } from "../lib/email/creator-invite";

const locales: InviteLocale[] = ["fr", "en", "ar"];
for (const locale of locales) {
  const mail = creatorInviteEmail({
    locale,
    channelName: "Ada",
    images: {
      logo: "lib/email/wayo-icon.png",
      hero: "lib/email/hero-icon-youtube.png",
      social: {
        youtube: "lib/email/social-youtube.png",
        instagram: "lib/email/social-instagram.png",
        linkedin: "lib/email/social-linkedin.png",
        tiktok: "lib/email/social-tiktok.png",
      },
    },
  });
  const name = locale === "fr" ? "creator-invite-preview.html" : `creator-invite-preview-${locale}.html`;
  writeFileSync(new URL(`../${name}`, import.meta.url), mail.html);
}
