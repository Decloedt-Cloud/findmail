import { NextResponse } from "next/server";
import { enforceRateLimit, jsonError, readJson } from "@/lib/api";
import { cancelWayoIcpSearch } from "@/lib/icp/cancel";
import { assertWayoAdsKey, bearerToken } from "@/lib/integrations/wayo-ads";
import { wayoAdsIcpCancelSchema } from "@/lib/schemas";

/**
 * Stop one request's channel search.
 *
 * The advertiser asked for the search from Wayo Ads and walked away from the
 * wait; this tells the run to stop instead of letting it spend a YouTube sweep
 * nobody is reading. Channels already proposed stay — stopping is not deleting.
 */
export async function POST(request: Request) {
  try {
    assertWayoAdsKey(bearerToken(request));
    await enforceRateLimit("wayo-ads:icp-cancel", 20, 60 * 1000);
    const input = wayoAdsIcpCancelSchema.parse(await readJson(request));
    const result = await cancelWayoIcpSearch(input);
    return NextResponse.json(result);
  } catch (error) {
    return jsonError(error);
  }
}
