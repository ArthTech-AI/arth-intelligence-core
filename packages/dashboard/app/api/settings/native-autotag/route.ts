/**
 * GET  /api/settings/native-autotag  → { enabled: boolean }
 * PUT  /api/settings/native-autotag  body { enabled: boolean } → { enabled: boolean }
 *
 * Toggles the `native_autotag_enabled` app setting that gates native-OTEL
 * auto-experiment tagging in the engine finalizer. OFF by default. The engine
 * reads this (cached ~15s) so a toggle takes effect within seconds.
 *
 * Auth: Bearer ARTH_ADMIN_TOKEN when configured; open in local-dev (no token).
 */

import { NextRequest, NextResponse } from "next/server";
import {
  getAppSetting,
  setAppSetting,
  NATIVE_AUTOTAG_KEY,
} from "@arth/engine";
import { getDb } from "@/lib/db";
import { checkAdminAuth } from "@/lib/admin-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  try {
    const raw = await getAppSetting(getDb(), NATIVE_AUTOTAG_KEY);
    return NextResponse.json({ enabled: raw === true || raw === "true" });
  } catch {
    return NextResponse.json({ enabled: false });
  }
}

export async function PUT(req: NextRequest) {
  if (!(await checkAdminAuth(req))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body: { enabled?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "Body must be { enabled: boolean }" }, { status: 400 });
  }
  try {
    await setAppSetting(getDb(), NATIVE_AUTOTAG_KEY, body.enabled);
    return NextResponse.json({ enabled: body.enabled });
  } catch {
    return NextResponse.json({ error: "Failed to persist setting" }, { status: 500 });
  }
}
