/**
 * POST /api/admin/export
 *
 * Builds a diagnostic bundle (zip) containing:
 *   - docker-logs.txt (or docker-unavailable.txt per EC-7)
 *   - pg-slice-<range>.json (redacted spans; no time window when session_id given)
 *   - metrics-session-<id>.json (native cost/token metrics)
 *   - session-segments-<id>.json, turn-cost-facts-<id>.json, traces-<id>.json,
 *     session-facets-<id>.json, run-narration-<id>.json, run-questions-<id>.json
 *     (full per-session tables — #184, now dumped for EVERY in-scope session — #198)
 *   - sessions-in-scope.txt (which sessions the dump covered + any truncation — #198)
 *   - claude-jsonl-*.jsonl (CC session transcript files for every in-scope session)
 *
 * SCOPE (#198): the full per-session dump + JSONL run for EVERY session in scope —
 * whether scoped by session_id, experiment, marker, or a plain time-range. Previously
 * only a single explicit session_id got the full bundle; every other scope got just
 * the span slice. The in-scope session set is resolved from the same filters as the
 * span slice (capped at 50, truncation recorded in sessions-in-scope.txt).
 *   - settings-redacted.json
 *   - redaction-manifest.txt
 *
 * Auth: Bearer token via ARTH_ADMIN_TOKEN env. If ARTH_ADMIN_TOKEN is unset,
 * access is allowed (local-dev default — single-user trust model).
 *
 * DEPLOY NOTE: Requires /var/run/docker.sock:ro mounted on the dashboard
 * container in docker-compose.yml for docker logs collection.
 * Without the socket mount, docker logs step gracefully degrades to
 * docker-unavailable.txt (EC-7).
 *
 * REDACTION LIMITATION: Only span attribute keys matching /^(content|message|prompt|text)$/i
 * are fully redacted. Non-standard keys (user_input, chat, etc.) will pass through.
 * Accepted for single-user local-dev use. See redaction.ts for details.
 */

import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { execFile, exec } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, readFile, rm, mkdir, copyFile, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";
import { checkAdminAuth } from "@/lib/admin-auth";
import { redactSpanAttributes, redactSettings, mergeManifests, renderManifest } from "@/lib/redaction";
import { bigintToStringReplacer } from "@/lib/serialize-bigint";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// Export can take up to 30s (SC-8) — Next.js default is 30s but we set explicitly.
export const maxDuration = 30;

const execAsync = promisify(exec);
// FIX-7: execFileAsync uses args array — no shell interpolation, prevents injection.
const execFileAsync = promisify(execFile);

const WARN_BYTES = 50 * 1024 * 1024; // 50 MB

type Db = ReturnType<typeof getDb>;

/**
 * Dump ALL per-session dimension tables for one session into the bundle (#184/#198):
 * native metrics, traces summary, session_segments, turn_cost_facts, session_facets,
 * and run_narration/run_questions (if the session maps to a cloud run). Each file is
 * suffixed by the session id so multiple sessions never collide. Every block is
 * non-fatal so one missing table can't sink the export. Called once per in-scope
 * session, so EVERY export scope (session / experiment / marker / time-range) gets the
 * same complete dump — not just single-session exports.
 */
async function dumpSessionTables(db: Db, tmpDir: string, sid: string): Promise<void> {
  const tag = sid.slice(0, 8);

  // metrics — native cost/token (the only data a no-toolkit baseline session emits)
  try {
    const metricRows = await db.execute(sql`
      SELECT metric_name, unit, value_double, value_int::text AS value_int,
             time_unix_nano::text AS time_unix_nano, service_name, model, attributes, ingested_at
      FROM metrics WHERE session_id_attr = ${sid}
      ORDER BY ingested_at ASC LIMIT 10000
    `);
    await writeFile(join(tmpDir, `metrics-session-${tag}.json`),
      JSON.stringify(Array.from(metricRows), bigintToStringReplacer, 2));
  } catch { /* non-fatal */ }

  // session_segments — logical work-unit splits
  try {
    const segRows = await db.execute(sql`
      SELECT id, session_id, segment_idx, started_at, ended_at, last_activity_at,
             boundary_reason, span_count, trace_ids_csv, cost_usd
      FROM session_segments WHERE session_id = ${sid}
      ORDER BY segment_idx ASC LIMIT 500
    `);
    await writeFile(join(tmpDir, `session-segments-${tag}.json`),
      JSON.stringify(Array.from(segRows), null, 2));
  } catch { /* non-fatal */ }

  // turn_cost_facts — per-turn cost & model attribution
  try {
    const costRows = await db.execute(sql`
      SELECT id::text, span_id, trace_id, session_id, project_id,
             primitive_type, primitive_qualified_name, primitive_namespace,
             parent_primitive_id, owner, owner_bucket, registry_version,
             model, model_tier, input_tok::text, output_tok::text,
             cache_write_tok::text, cache_read_tok::text,
             cost_usd, cost_source, start_unix_ns::text,
             owner_source, classified_at, created_at
      FROM turn_cost_facts WHERE session_id = ${sid}
      ORDER BY start_unix_ns ASC NULLS LAST LIMIT 10000
    `);
    await writeFile(join(tmpDir, `turn-cost-facts-${tag}.json`),
      JSON.stringify(Array.from(costRows), bigintToStringReplacer, 2));
  } catch { /* non-fatal */ }

  // session_facets_v1 — session-level outcome / goal / satisfaction facets
  try {
    const facetRows = await db.execute(sql`
      SELECT id, session_id, project_id, outcome, session_type, claude_helpfulness,
             brief_summary, underlying_goal, primary_success, goal_categories,
             friction_counts, satisfaction_counts, ingested_at
      FROM session_facets_v1 WHERE session_id = ${sid} LIMIT 100
    `);
    await writeFile(join(tmpDir, `session-facets-${tag}.json`),
      JSON.stringify(Array.from(facetRows), null, 2));
  } catch { /* non-fatal */ }

  // traces — per-trace summary (complements the span slice)
  try {
    const traceRows = await db.execute(sql`
      SELECT trace_id, session_id, project_id, tool, skill_name, outcome,
             duration_ms, span_count, cost_usd, model, started_at, ended_at
      FROM traces WHERE session_id = ${sid}
      ORDER BY started_at ASC LIMIT 500
    `);
    await writeFile(join(tmpDir, `traces-${tag}.json`),
      JSON.stringify(Array.from(traceRows), null, 2));
  } catch { /* non-fatal */ }

  // run_narration + run_questions — cloud run data keyed by run_id (via run_phases.session_id)
  try {
    const runIdRows = await db.execute<{ run_id: string }>(sql`
      SELECT DISTINCT run_id FROM run_phases WHERE session_id = ${sid} LIMIT 1
    `);
    const cloudRunId = runIdRows[0]?.run_id;
    if (cloudRunId) {
      const narrationRows = await db.execute(sql`
        SELECT id, run_id, phase_id, kind, payload, seq::text, created_at
        FROM run_narration WHERE run_id = ${cloudRunId}
        ORDER BY seq ASC LIMIT 5000
      `);
      await writeFile(join(tmpDir, `run-narration-${cloudRunId.slice(0, 8)}.json`),
        JSON.stringify(Array.from(narrationRows), bigintToStringReplacer, 2));

      const questionRows = await db.execute(sql`
        SELECT id, run_id, phase_id, question, choices, default_choice,
               multi_select, status, answer, asked_at, answered_at, expires_at
        FROM run_questions WHERE run_id = ${cloudRunId}
        ORDER BY asked_at ASC LIMIT 1000
      `);
      await writeFile(join(tmpDir, `run-questions-${cloudRunId.slice(0, 8)}.json`),
        JSON.stringify(Array.from(questionRows), null, 2));
    }
  } catch { /* non-fatal — not all sessions have an associated cloud run */ }
}

export async function POST(req: NextRequest) {
  if (!(await checkAdminAuth(req))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // ─── Options (query params) ─────────────────────────────────────────────
  const url = new URL(req.url);
  const sinceHoursRaw = url.searchParams.get("since_hours");
  const sinceHoursParsed = sinceHoursRaw ? Number.parseInt(sinceHoursRaw, 10) : 24;
  const sinceHours =
    Number.isFinite(sinceHoursParsed) && sinceHoursParsed >= 1 && sinceHoursParsed <= 720
      ? sinceHoursParsed
      : 24; // clamp to [1, 720] (1h..30d), invalid → default 24h
  const includeDockerLogs = url.searchParams.get("include_docker_logs") !== "false"; // default true

  // Scope filters — all optional. Sanitize to safe identifier chars only
  // (defense-in-depth; we parameterize the SQL, but no junk in filenames either).
  const SAFE = /^[a-zA-Z0-9_.:\- ()]+$/;
  function clean(v: string | null): string | null {
    if (!v) return null;
    const trimmed = v.trim();
    if (!trimmed || !SAFE.test(trimmed)) return null;
    return trimmed;
  }
  const experiment = clean(url.searchParams.get("experiment"));
  const marker = clean(url.searchParams.get("marker"));
  const sessionId = clean(url.searchParams.get("session_id"));

  const bundleId = randomBytes(8).toString("hex");
  const tmpDir = join(tmpdir(), `arth-export-${bundleId}`);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rangeTag = sinceHours >= 24 ? `${Math.round(sinceHours / 24)}d` : `${sinceHours}h`;
  // Filename includes scope so users can tell exports apart.
  const scopeTag = [
    sessionId ? `sess-${sessionId.slice(0, 8)}` : null,
    experiment ? `exp-${experiment.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 24)}` : null,
    marker ? `mk-${marker.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 24)}` : null,
  ].filter(Boolean).join("-");
  const zipPath = join(
    tmpdir(),
    `arth-diagnostics-${rangeTag}${scopeTag ? "-" + scopeTag : ""}-${timestamp}.zip`,
  );

  try {
    await mkdir(tmpDir, { recursive: true });

    const db = getDb();
    const manifests: ReturnType<typeof redactSpanAttributes>["manifest"][] = [];

    // ─── 1. Docker logs (optional) ──────────────────────────────────────────
    let dockerLogsContent = "";
    if (!includeDockerLogs) {
      await writeFile(
        join(tmpDir, "docker-logs-skipped.txt"),
        "Docker log collection was disabled for this export (include_docker_logs=false).\n",
      );
    } else try {
      // List running containers then collect logs
      const { stdout: containerList } = await execAsync(
        "docker ps --format '{{.Names}}' 2>/dev/null",
        { timeout: 10_000 },
      );
      const containers = containerList.trim().split("\n").filter(Boolean);

      if (containers.length === 0) {
        dockerLogsContent = "No running Docker containers found.\n";
      } else {
        const logParts: string[] = [];
        for (const name of containers) {
          try {
            // FIX-7: Use execFileAsync with args array — no shell interpolation.
            // 'name' comes from docker ps output and must not be injected into a shell.
            const { stdout: logs, stderr: logsErr } = await execFileAsync(
              "docker",
              ["logs", "--tail", "500", "--timestamps", name],
              { timeout: 15_000 },
            );
            logParts.push(`=== Container: ${name} ===\n${logs}${logsErr}\n`);
          } catch {
            logParts.push(`=== Container: ${name} === (log collection failed)\n\n`);
          }
        }
        dockerLogsContent = logParts.join("\n");
      }
      await writeFile(join(tmpDir, "docker-logs.txt"), dockerLogsContent);
    } catch (err) {
      // EC-7: Docker daemon unreachable — graceful degradation
      const detail = err instanceof Error ? err.message : String(err);
      await writeFile(
        join(tmpDir, "docker-unavailable.txt"),
        `Docker daemon was not reachable during export.\nDetail: ${detail}\n`,
      );
    }

    // ─── 2. Postgres span slice (since_hours + optional scope filters) ──────
    // postgres-js driver doesn't auto-convert Date in sql`` template params;
    // pass an ISO string and let TIMESTAMPTZ cast it.
    const since24h = new Date(Date.now() - sinceHours * 60 * 60 * 1000).toISOString();
    // When a session is explicitly requested the session_id scopes queries
    // precisely — drop the time window so sessions older than sinceHours
    // aren't silently excluded (#184).
    const spanTimeFilter = sessionId ? sql`` : sql`AND t.started_at >= ${since24h}`;

    // Build optional WHERE clauses for scope filters. All AND-composed.
    // - experiment: matches arth.experiment OR (for "baseline (observer-only)") arth.observe_only=true
    // - marker: includes spans within ±5min of any matching marker, plus the marker span itself
    // - session_id: limits traces to a specific session
    const OBS_LABEL = "baseline (observer-only)";
    const isObserverOnly = experiment === OBS_LABEL;
    const experimentFilter = experiment
      ? isObserverOnly
        ? sql`AND (t.attributes ? 'arth.observe_only') AND NOT (t.attributes ? 'arth.experiment')`
        : sql`AND t.attributes->>'arth.experiment' = ${experiment}`
      : sql``;
    const sessionFilter = sessionId
      ? sql`AND t.session_id = ${sessionId}`
      : sql``;

    // Marker bound: when a marker is requested, resolve it to (session_id, end_ns)
    // and slice spans to those that ended at or before the marker timestamp on
    // the same trace. This makes "export up to marker" return the actual
    // pre-marker history, not the whole trace. JSONL slicing uses the same
    // timestamp (see below). When marker is set without session_id, we still
    // bound by end_ns within the marker's own trace.
    let markerEndNs: bigint | null = null;
    let markerSessionId: string | null = null;
    let markerTraceId: string | null = null;
    let markerEndedAtIso: string | null = null;
    if (marker) {
      const markerRow = await db.execute<{
        trace_id: string;
        end_ns: string | null;
        session_id: string | null;
      }>(sql`
        SELECT s.trace_id, s.end_ns::text AS end_ns, t.session_id
        FROM spans s
        JOIN traces t ON s.trace_id = t.trace_id
        WHERE s.attributes->>'arth.marker.label' = ${marker}
          ${sessionId ? sql`AND t.session_id = ${sessionId}` : sql``}
        ORDER BY s.end_ns DESC
        LIMIT 1
      `);
      const mk = Array.from(markerRow)[0];
      if (mk?.end_ns) {
        markerEndNs = BigInt(mk.end_ns);
        markerTraceId = mk.trace_id;
        markerSessionId = mk.session_id;
        // ISO for JSONL line filtering (marker end_ns is unix-ns; convert to ms)
        markerEndedAtIso = new Date(Number(markerEndNs / 1_000_000n)).toISOString();
      }
    }
    const markerFilter = marker
      ? markerEndNs !== null && markerTraceId
        ? sql`AND s.trace_id = ${markerTraceId} AND s.end_ns <= ${markerEndNs.toString()}::bigint`
        : sql`
          AND s.trace_id IN (
            SELECT DISTINCT trace_id FROM spans
            WHERE attributes->>'arth.marker.label' = ${marker}
          )
        `
      : sql``;

    const spanRows = await db.execute<{
      span_id: string;
      trace_id: string;
      name: string;
      event_type: string | null;
      skill_name: string | null;
      agent_name: string | null;
      duration_ms: number | null;
      start_ns: string | null;
      end_ns: string | null;
      attributes: Record<string, unknown> | null;
    }>(sql`
      SELECT
        s.span_id, s.trace_id, s.name, s.event_type, s.skill_name,
        s.agent_name, s.duration_ms, s.start_ns::text, s.end_ns::text,
        s.attributes
      FROM spans s
      JOIN traces t ON s.trace_id = t.trace_id
      WHERE 1=1
      ${spanTimeFilter}
      ${experimentFilter}
      ${sessionFilter}
      ${markerFilter}
      LIMIT 10000
    `);

    const rawSpans = Array.from(spanRows);

    // Extract attributes for redaction
    const attrsOnly = rawSpans.map((r) => (r.attributes ?? {}) as Record<string, unknown>);
    const { data: redactedAttrs, manifest: spanManifest } = redactSpanAttributes(attrsOnly);
    manifests.push(spanManifest);

    const redactedSpans = rawSpans.map((r, i) => ({
      ...r,
      attributes: redactedAttrs[i],
    }));

    await writeFile(
      join(tmpDir, `pg-slice-${rangeTag}.json`),
      JSON.stringify(redactedSpans, bigintToStringReplacer, 2),
    );

    // ─── 2b/2c. Full per-session dump for EVERY in-scope session (#184/#198) ──
    // Resolve the set of sessions this export covers — from WHATEVER scope was
    // given — then dump ALL dimension tables for each. This makes diagnostics /
    // experiment / marker / time-range exports as complete as a single-session
    // export (metrics, traces, segments, cost facts, facets, narration/Q&A), not
    // just the span slice.
    const scopeSessionIds = new Set<string>();
    if (sessionId) scopeSessionIds.add(sessionId);          // explicit (may be metrics-only, no spans)
    if (markerSessionId) scopeSessionIds.add(markerSessionId);
    // Sessions whose spans are in the exported slice — same filters as the span
    // query, so experiment / time-range / marker scopes resolve their real set.
    const SESSION_CAP = 50;
    try {
      const scopeRows = await db.execute<{ session_id: string | null }>(sql`
        SELECT DISTINCT t.session_id
        FROM spans s
        JOIN traces t ON s.trace_id = t.trace_id
        WHERE 1=1
        ${spanTimeFilter}
        ${experimentFilter}
        ${sessionFilter}
        ${markerFilter}
          AND t.session_id IS NOT NULL
        LIMIT ${SESSION_CAP + 1}
      `);
      for (const r of Array.from(scopeRows)) {
        if (r.session_id) scopeSessionIds.add(r.session_id);
      }
    } catch { /* non-fatal — fall back to explicit/marker ids */ }

    // Cap to keep the bundle bounded; never truncate silently.
    let scopeIdList = Array.from(scopeSessionIds);
    const truncatedSessions = Math.max(0, scopeIdList.length - SESSION_CAP);
    if (truncatedSessions > 0) scopeIdList = scopeIdList.slice(0, SESSION_CAP);

    for (const sid of scopeIdList) {
      await dumpSessionTables(db, tmpDir, sid);
    }

    await writeFile(
      join(tmpDir, "sessions-in-scope.txt"),
      [
        `scope: ${sessionId ? "session" : marker ? "marker" : experiment ? "experiment" : "time-range"}`,
        `sessions_dumped: ${scopeIdList.length}`,
        `sessions_truncated: ${truncatedSessions}${truncatedSessions > 0 ? ` (cap ${SESSION_CAP})` : ""}`,
        ...scopeIdList,
      ].join("\n") + "\n",
    );

    // ─── 2d. CC JSONL session files ──────────────────────────────────────────
    // Toolkit-vs-baseline qualitative analysis needs the actual session
    // transcripts, not just the DB slice. We resolve the JSONL path from
    // session_watcher_offsets.file_path (the watcher records this when it
    // first sees a file) and copy the main JSONL plus any subagent JSONLs.
    //
    // When marker is set, slice the JSONL by line timestamp <= marker time
    // so the bundle matches the spans cut.
    //
    // Gracefully degrades: writes claude-jsonls-unavailable.txt if the path
    // can't be read (e.g. dashboard container without ~/.claude mounted).
    // Reuse the SAME in-scope session set resolved above (#198) — covers explicit
    // session, marker's session, and every experiment/time-range session — so the
    // JSONL transcripts always match the per-session table dump.
    const sessionIdsForJsonl = scopeSessionIds;

    if (scopeIdList.length > 0) {
      try {
        const ids = scopeIdList;
        // postgres-js doesn't serialize JS arrays as PG array literals via the
        // `${arr}::text[]` pattern — it sends the whole thing as a single
        // string and fails with "malformed array literal". Build an explicit
        // sql IN list instead.
        const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `);
        const offsetRows = await db.execute<{ file_path: string; session_id: string }>(sql`
          SELECT file_path, session_id
          FROM session_watcher_offsets
          WHERE session_id IN (${idList})
          ORDER BY length(file_path) ASC
          LIMIT 200
        `);
        const paths = Array.from(offsetRows).map((r) => r.file_path).filter(Boolean);
        if (paths.length === 0) {
          await writeFile(
            join(tmpDir, "claude-jsonls-unavailable.txt"),
            `No JSONL paths recorded for sessions [${Array.from(sessionIdsForJsonl).join(", ")}] in session_watcher_offsets.\n` +
              `Either the watcher never saw these sessions, or they were toolkit-owned and skipped.\n`,
          );
        } else {
          let copied = 0;
          let skipped = 0;
          const errors: string[] = [];
          for (const p of paths) {
            try {
              await stat(p);
            } catch {
              errors.push(`MISSING: ${p}`);
              skipped++;
              continue;
            }
            const isSubagent = p.includes("/subagents/");
            const destName = isSubagent
              ? `claude-jsonl-subagent-${basename(p)}`
              : `claude-jsonl-main-${basename(p)}`;
            const destPath = join(tmpDir, destName);
            try {
              if (markerEndedAtIso) {
                // Slice to lines with timestamp <= marker time. CC JSONL lines
                // are JSON objects with a `timestamp` ISO field.
                const raw = await readFile(p, "utf8");
                const kept: string[] = [];
                for (const line of raw.split("\n")) {
                  if (!line.trim()) continue;
                  try {
                    const obj = JSON.parse(line) as { timestamp?: string };
                    if (!obj.timestamp || obj.timestamp <= markerEndedAtIso) {
                      kept.push(line);
                    }
                  } catch {
                    // Tolerate malformed lines — include them; analyst can decide.
                    kept.push(line);
                  }
                }
                await writeFile(destPath, kept.join("\n") + "\n");
              } else {
                await copyFile(p, destPath);
              }
              copied++;
            } catch (e) {
              errors.push(`READFAIL ${p}: ${e instanceof Error ? e.message : String(e)}`);
              skipped++;
            }
          }
          await writeFile(
            join(tmpDir, "claude-jsonls-manifest.txt"),
            [
              `session_ids: ${Array.from(sessionIdsForJsonl).join(", ")}`,
              `experiment: ${experiment ?? "(none)"}`,
              `marker: ${marker ?? "(none)"}`,
              `marker_cutoff_iso: ${markerEndedAtIso ?? "(none)"}`,
              `files_copied: ${copied}`,
              `files_skipped: ${skipped}`,
              ...errors,
            ].join("\n") + "\n",
          );
        }
      } catch (err) {
        await writeFile(
          join(tmpDir, "claude-jsonls-unavailable.txt"),
          `Failed to read session_watcher_offsets: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    // ─── 3. Redacted settings ────────────────────────────────────────────────
    const rawSettings: Record<string, unknown> = {
      DATABASE_URL: process.env.DATABASE_URL ?? null,
      ENGINE_URL: process.env.ENGINE_URL ?? process.env.ENGINE_OTLP_URL ?? null,
      NODE_ENV: process.env.NODE_ENV ?? null,
      // Add more config keys here as needed — values will be scrubbed by redactor
      ARTH_ADMIN_TOKEN: process.env.ARTH_ADMIN_TOKEN ? "[configured]" : "[not set]",
    };

    const { data: redactedSettingsData, manifest: settingsManifest } =
      redactSettings(rawSettings);
    manifests.push(settingsManifest);

    await writeFile(
      join(tmpDir, "settings-redacted.json"),
      JSON.stringify(redactedSettingsData, null, 2),
    );

    // ─── 4. Redaction manifest ───────────────────────────────────────────────
    const combinedManifest = manifests.reduce(mergeManifests, {
      redactedKeys: [],
      redactedPatterns: [],
      totalRowsAffected: 0,
    });

    await writeFile(
      join(tmpDir, "redaction-manifest.txt"),
      renderManifest(combinedManifest),
    );

    // ─── 5. Build zip ────────────────────────────────────────────────────────
    await execAsync(`zip -j ${zipPath} ${tmpDir}/*`, { timeout: 20_000 });

    const zipBytes = await readFile(zipPath);

    // 50 MB warning — log to stderr; still return the bundle
    if (zipBytes.byteLength > WARN_BYTES) {
      process.stderr.write(
        `[admin/export] WARNING: bundle is ${(zipBytes.byteLength / 1024 / 1024).toFixed(1)} MB > 50 MB threshold\n`,
      );
    }

    const filename = `arth-diagnostics-${timestamp}.zip`;

    return new NextResponse(zipBytes, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(zipBytes.byteLength),
      },
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[admin/export] failed:", err);
    return NextResponse.json({ error: "Export failed", detail }, { status: 503 });
  } finally {
    // Cleanup temp files — best effort
    rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    rm(zipPath, { force: true }).catch(() => undefined);
  }
}
