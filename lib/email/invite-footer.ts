const FONT =
  "Tahoma, 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, 'Helvetica Neue', Arial, sans-serif";

const SITE = "https://wayo-ads.com";

/** Same operator block the public legal notice falls back to. */
const COMPANY = "Wayo Ads";
const ADDRESS = "Cariocca Business Park, 2 Sawley Road, Manchester, England, M40 8BB, United Kingdom";
const SUPPORT = "support@wayo-ads.com";

const SOCIAL = [
  { key: "youtube", file: "social-youtube.png", cid: "social-youtube", href: "https://www.youtube.com/@Wayo-ads", alt: "YouTube" },
  { key: "instagram", file: "social-instagram.png", cid: "social-instagram", href: "https://www.instagram.com/wayo.ads/", alt: "Instagram" },
  { key: "linkedin", file: "social-linkedin.png", cid: "social-linkedin", href: "https://www.linkedin.com/company/wayo-ads/", alt: "LinkedIn" },
  { key: "tiktok", file: "social-tiktok.png", cid: "social-tiktok", href: "https://www.tiktok.com/@wayo.ads", alt: "TikTok" },
] as const;

export type SocialKey = (typeof SOCIAL)[number]["key"];
type InviteLocale = "en" | "fr" | "ar";

export const INVITE_SOCIAL_FILES = SOCIAL.map((item) => ({ filename: item.file, cid: item.cid }));

const LABELS: Record<InviteLocale, { tagline: string; support: string; privacy: string; terms: string }> = {
  en: {
    tagline: "Connecting brands with YouTube creators.",
    support: "Support",
    privacy: "Privacy Policy",
    terms: "Terms of Service",
  },
  fr: {
    tagline: "Nous relions les marques aux créateurs YouTube.",
    support: "Support",
    privacy: "Politique de confidentialité",
    terms: "Conditions d'utilisation",
  },
  ar: {
    tagline: "نربط العلامات بصنّاع يوتيوب.",
    support: "الدعم",
    privacy: "سياسة الخصوصية",
    terms: "شروط الخدمة",
  },
};

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Keep the address from turning into a map link. */
function soften(text: string): string {
  return esc(text).replace(/(\d)/g, "$1&#8203;").replace(/([.@/+-])/g, "$1&#8203;");
}

function publicUrl(locale: InviteLocale, path: string): string {
  return locale === "en" ? `${SITE}${path}` : `${SITE}/${locale}${path}`;
}

export function inviteFooterHtml(input: {
  locale: InviteLocale;
  logoSrc: string;
  socialSrc: Record<SocialKey, string>;
}): string {
  const labels = LABELS[input.locale];
  const rtl = input.locale === "ar";
  const pad = rtl ? "padding-left:8px;" : "padding-right:8px;";
  const icons = SOCIAL.map((item, index) => {
    const gap = index === 0 ? "0" : rtl ? "0 10px 0 0" : "0 0 0 10px";
    return `<td style="padding:${gap};vertical-align:middle;"><a href="${item.href}" style="text-decoration:none;"><img src="${input.socialSrc[item.key]}" width="24" height="24" alt="${esc(item.alt)}" style="display:block;border:0;width:24px;height:24px;" /></a></td>`;
  }).join("");
  const year = new Date().getFullYear();
  return `<tr>
    <td style="padding:8px 28px 0;"><div style="height:1px;background:#2a2a2a;"></div></td>
  </tr>
  <tr>
    <td dir="${rtl ? "rtl" : "ltr"}" style="padding:20px 28px 28px;text-align:center;${rtl ? "direction:rtl;" : ""}">
      <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto 12px;"><tr>
        <td style="${pad}vertical-align:middle;"><img src="${input.logoSrc}" width="24" height="24" alt="" style="display:block;border:0;width:24px;height:24px;" /></td>
        <td style="vertical-align:middle;font-family:${FONT};font-size:15px;font-weight:600;color:#f7f7f7;">Wayo Ads</td>
      </tr></table>
      <p style="margin:0 0 12px;font-family:${FONT};font-size:12px;line-height:1.5;color:#9ca3af;">${esc(labels.tagline)}</p>
      <p style="margin:0 0 14px;font-family:${FONT};font-size:13px;line-height:1.6;color:#d1d5db;">
        <a href="mailto:${SUPPORT}" style="color:#d1d5db;text-decoration:underline;">${esc(labels.support)}</a>
        &nbsp;&middot;&nbsp;
        <a href="${publicUrl(input.locale, "/privacy")}" style="color:#d1d5db;text-decoration:underline;">${esc(labels.privacy)}</a>
        &nbsp;&middot;&nbsp;
        <a href="${publicUrl(input.locale, "/terms")}" style="color:#d1d5db;text-decoration:underline;">${esc(labels.terms)}</a>
      </p>
      <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto 14px;"><tr>${icons}</tr></table>
      <p dir="ltr" style="margin:0;font-family:${FONT};font-size:12px;line-height:1.5;color:#b0b5be;direction:ltr;">&copy; ${year} ${COMPANY} &mdash; ${soften(ADDRESS)}</p>
    </td>
  </tr>`;
}

export function inviteFooterText(locale: InviteLocale): string[] {
  const labels = LABELS[locale];
  const year = new Date().getFullYear();
  return [
    "—",
    "Wayo Ads",
    labels.tagline,
    SITE,
    `Support: ${SUPPORT}`,
    `${labels.privacy}: ${publicUrl(locale, "/privacy")}`,
    `${labels.terms}: ${publicUrl(locale, "/terms")}`,
    ...SOCIAL.map((item) => `${item.alt}: ${item.href}`),
    `© ${year} ${COMPANY} — ${ADDRESS}`,
  ];
}
