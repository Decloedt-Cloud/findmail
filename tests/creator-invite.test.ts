import { describe, expect, it } from "vitest";
import { INVITE_IMAGE_CIDS, creatorHomeUrl, creatorInviteEmail, inviteLocale } from "@/lib/email/creator-invite";

describe("creator invite", () => {
  it("follows the channel language", () => {
    expect(inviteLocale("fr")).toBe("fr");
    expect(inviteLocale("ar-MA")).toBe("ar");
    expect(inviteLocale("en")).toBe("en");
    expect(inviteLocale(null)).toBe("en");
  });

  it("renders the poster invitation in the channel language", () => {
    const french = creatorInviteEmail({ locale: "fr", channelName: "Ada <script>" });
    expect(french.subject).toContain("contrats de marque");
    expect(french.html).toContain(`cid:${INVITE_IMAGE_CIDS.logo}`);
    expect(french.html).toContain(`cid:${INVITE_IMAGE_CIDS.hero}`);
    expect(french.html).toContain("Wayo Ads");
    expect(french.html).not.toContain("wayo-ads.com/icon.png");
    expect(french.html).toContain("Transformez votre audience YouTube en");
    expect(french.html).toContain("5 M+ entreprises");
    expect(french.html).toContain("Connecter ma chaîne YouTube");
    expect(french.html).toContain(creatorHomeUrl("fr"));
    expect(french.html).toContain("#F47A1F");
    expect(french.html).not.toContain("<script>");
    expect(french.text).toContain("Ada <script>");
    expect(french.html).toContain("mailto:support@wayo-ads.com");
    expect(french.html).toContain("https://wayo-ads.com/fr/privacy");
    expect(french.html).toContain("https://wayo-ads.com/fr/terms");
    expect(french.html).toContain("cid:social-youtube");
    expect(french.html).not.toContain("Préférences de notification");
    expect(french.text).toContain(creatorHomeUrl("fr"));

    const arabic = creatorInviteEmail({ locale: "ar", channelName: "" });
    expect(arabic.html).toContain('dir="rtl"');
    expect(arabic.html).toContain(creatorHomeUrl("ar"));
    expect(arabic.html).toContain("اربط قناتي على يوتيوب");
    expect(arabic.html).toContain("5 ملايين+ شركة");
  });
});
