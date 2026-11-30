import { INVITE_SOCIAL_FILES, inviteFooterHtml, inviteFooterText, type SocialKey } from "./invite-footer";

const SITE = "https://wayo-ads.com";

/** The creator homepage. English has no locale prefix. */
export function creatorHomeUrl(locale: InviteLocale): string {
  const path = locale === "en" ? "/for-creators" : `/${locale}/for-creators`;
  return `${SITE}${path}`;
}

/** Both files live in lib/email and are attached with the message. */
export const INVITE_IMAGE_CIDS = {
  logo: "wayo-logo",
  hero: "invite-hero",
} as const;

export const WAYO_LOGO_CID = INVITE_IMAGE_CIDS.logo;

export function inviteImageFiles(_locale: InviteLocale) {
  return [
    { filename: "wayo-icon.png", cid: INVITE_IMAGE_CIDS.logo },
    { filename: "hero-icon-youtube.png", cid: INVITE_IMAGE_CIDS.hero },
    ...INVITE_SOCIAL_FILES,
  ];
}

export type InviteLocale = "en" | "fr" | "ar";

export type InviteImages = {
  logo: string;
  hero: string;
  social?: Partial<Record<SocialKey, string>>;
};

type InviteCopy = {
  subject: string;
  preheader: string;
  headline: string;
  accent: string;
  lede: string;
  cta: string;
};

const COPY: Record<InviteLocale, InviteCopy> = {
  en: {
    subject: "Turn your YouTube audience into brand deals.",
    preheader: "Get matched with brands from a network of 5M+ companies.",
    headline: "Turn your YouTube audience into",
    accent: "brand deals.",
    lede: "Get matched with brands from a network of 5M+ companies. Name your price.",
    cta: "Connect my YouTube channel",
  },
  fr: {
    subject: "Transformez votre audience YouTube en contrats de marque.",
    preheader: "Soyez mis en relation avec des marques, dans un réseau de 5 M+ entreprises.",
    headline: "Transformez votre audience YouTube en",
    accent: "contrats de marque.",
    lede: "Soyez mis en relation avec des marques, dans un réseau de 5 M+ entreprises. Fixez votre prix.",
    cta: "Connecter ma chaîne YouTube",
  },
  ar: {
    subject: "حوّل جمهور YouTube إلى صفقات مع علامات تجارية.",
    preheader: "تواصل مع علامات ضمن شبكة من 5 ملايين+ شركة.",
    headline: "حوّل جمهور YouTube إلى",
    accent: "صفقات مع علامات تجارية.",
    lede: "تواصل مع علامات ضمن شبكة من 5 ملايين+ شركة. حدّد سعرك.",
    cta: "اربط قناتي على يوتيوب",
  },
};

export function inviteLocale(language: string | null | undefined): InviteLocale {
  const value = (language ?? "").trim().toLowerCase();
  if (value.startsWith("fr")) return "fr";
  if (value.startsWith("ar")) return "ar";
  return "en";
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function creatorInviteEmail(input: {
  locale: InviteLocale;
  channelName?: string | null;
  images?: Partial<InviteImages>;
}): { subject: string; html: string; text: string } {
  const copy = COPY[input.locale];
  const logo = input.images?.logo ?? `cid:${INVITE_IMAGE_CIDS.logo}`;
  const hero = input.images?.hero ?? `cid:${INVITE_IMAGE_CIDS.hero}`;
  const social = {
    youtube: input.images?.social?.youtube ?? "cid:social-youtube",
    instagram: input.images?.social?.instagram ?? "cid:social-instagram",
    linkedin: input.images?.social?.linkedin ?? "cid:social-linkedin",
    tiktok: input.images?.social?.tiktok ?? "cid:social-tiktok",
  };
  const rtl = input.locale === "ar";
  const name = input.channelName?.trim() ?? "";
  const html = `<!DOCTYPE html>
<html lang="${input.locale}" dir="${rtl ? "rtl" : "ltr"}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(copy.subject)}</title>
</head>
<body style="margin:0;padding:0;background:#0c0c0c;">
  <div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(copy.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0c0c0c" style="background:#0c0c0c;">
    <tr>
      <td align="center" style="padding:28px 16px 40px;">
        <table role="presentation" width="420" cellpadding="0" cellspacing="0" bgcolor="#111111" style="width:420px;max-width:420px;background:#111111;border-radius:28px;">
          <tr>
            <td align="center" style="padding:32px 28px 0;font-family:Arial,Helvetica,sans-serif;">
              <img src="${logo}" width="44" height="44" alt="Wayo Ads" style="display:block;margin:0 auto 10px;border:0;" />
              <span style="font-size:22px;line-height:1;font-weight:700;color:#ffffff;">Wayo </span><span style="font-size:22px;line-height:1;font-weight:700;color:#F47A1F;">Ads</span>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:28px 28px 0;font-family:Arial,Helvetica,sans-serif;text-align:center;">
              <h1 style="margin:0;font-size:34px;line-height:1.05;font-weight:700;letter-spacing:-0.03em;color:#ffffff;">${escapeHtml(copy.headline)}</h1>
              <p style="margin:8px 0 0;font-size:34px;line-height:1.05;font-weight:700;letter-spacing:-0.03em;color:#F47A1F;">${escapeHtml(copy.accent)}</p>
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:18px 32px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.45;color:#bdbdbd;text-align:center;">
              ${escapeHtml(copy.lede)}
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:8px 8px 0;line-height:0;font-size:0;">
              <img src="${hero}" width="404" alt="" style="display:block;width:100%;max-width:404px;height:auto;border:0;" />
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:8px 28px 12px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" bgcolor="#F47A1F" style="border-radius:999px;background:#F47A1F;">
                    <a href="${creatorHomeUrl(input.locale)}" style="display:block;padding:16px 20px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.2;font-weight:700;color:#ffffff;text-decoration:none;">${escapeHtml(copy.cta)}</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          ${inviteFooterHtml({ locale: input.locale, logoSrc: logo, socialSrc: social })}
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
  const text = [
    name ? `${name}` : "",
    copy.headline,
    copy.accent,
    copy.lede,
    "",
    `${copy.cta}: ${creatorHomeUrl(input.locale)}`,
    "",
    ...inviteFooterText(input.locale),
  ]
    .filter((line, index) => index !== 0 || line !== "")
    .join("\n");
  return { subject: copy.subject, html, text };
}
