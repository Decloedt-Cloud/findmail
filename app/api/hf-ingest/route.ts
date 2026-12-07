import { NextResponse } from "next/server";
import { ApiError, jsonError, readJson, requireAdmin, requireUser } from "@/lib/api";
import { cancelHfIngest, hfIngestState, setHfIngestTarget, startHfIngest } from "@/lib/jobs/hf-control";

export async function GET() {
  try {
    const user = await requireUser();
    const state = await hfIngestState();
    return NextResponse.json({ ...state, canControl: user.role === "ADMIN" });
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * Start or cancel a Hugging Face ingest. Admin-only: the run writes to the
 * shared catalog, so one member must not spend the instance's rate limit for
 * everyone.
 */
export async function POST(request: Request) {
  try {
    const user = await requireAdmin();
    const body = (await readJson(request)) as {
      action?: unknown;
      target?: unknown;
      countries?: unknown;
    };
    const action = typeof body.action === "string" ? body.action : "";

    if (action === "start") {
      const target = Number(body.target);
      const countries = Array.isArray(body.countries)
        ? body.countries.filter((code): code is string => typeof code === "string")
        : undefined;
      /* No target in the body: the saved one. The card's field is the single
         place the size of a run is decided. */
      const { queuedJobId, ...state } = await startHfIngest(user.id, {
        target: Number.isFinite(target) && target > 0 ? Math.floor(target) : undefined,
        countries,
      });
      return NextResponse.json({ state, queuedJobId });
    }
    if (action === "save-target") {
      return NextResponse.json({ state: await setHfIngestTarget(user.id, body.target) });
    }
    if (action === "cancel") {
      return NextResponse.json({ state: await cancelHfIngest(user.id) });
    }
    throw new ApiError(400, "Unknown action. Use `start`, `cancel` or `save-target`.");
  } catch (error) {
    return jsonError(error);
  }
}
