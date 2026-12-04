import { NextResponse } from "next/server";
import { ApiError, jsonError, readJson, requireAdmin, requireUser } from "@/lib/api";
import { harvestControlState, clearCooldownAndStartHarvest, pauseHarvest, resumeHarvest } from "@/lib/jobs/harvest-control";

export async function GET() {
  try {
    const user = await requireUser();
    const state = await harvestControlState();
    return NextResponse.json({ ...state, canControl: user.role === "ADMIN" });
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * Pause or resume the continuous ICP harvest. Admin-only: the sweep is shared by
 * every account on the instance, so one member must not stop it for everyone.
 */
export async function POST(request: Request) {
  try {
    const user = await requireAdmin();
    const body = (await readJson(request)) as { action?: unknown };
    const action = typeof body.action === "string" ? body.action : "";

    if (action === "pause") {
      return NextResponse.json({ state: await pauseHarvest(user.id) });
    }
    if (action === "resume" || action === "start") {
      const { queuedJobId, ...state } = await resumeHarvest(user.id);
      return NextResponse.json({ state, queuedJobId });
    }
    if (action === "clear-cooldown") {
      const { queuedJobId, ...state } = await clearCooldownAndStartHarvest(user.id);
      return NextResponse.json({ state, queuedJobId });
    }
    throw new ApiError(400, "Unknown action. Use `start`, `pause`, `resume` or `clear-cooldown`.");
  } catch (error) {
    return jsonError(error);
  }
}
