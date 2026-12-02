import { NextResponse } from "next/server";
import { enforceRateLimit, jsonError, readJson } from "@/lib/api";
import { markInviteEmailsMissing } from "@/lib/integrations/email-bounces";
import { assertWayoAdsKey, bearerToken } from "@/lib/integrations/wayo-ads";
import { wayoAdsEmailBouncesSchema } from "@/lib/schemas";

export async function POST(request: Request) {
  try {
    assertWayoAdsKey(bearerToken(request));
    await enforceRateLimit("wayo-ads:email-bounces", 30, 60 * 1000);
    const input = wayoAdsEmailBouncesSchema.parse(await readJson(request));
    const result = await markInviteEmailsMissing(input.emails);
    return NextResponse.json(result);
  } catch (error) {
    return jsonError(error);
  }
}
