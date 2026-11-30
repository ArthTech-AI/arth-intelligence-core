import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import path from "node:path";
import { getProjectById } from "@/lib/queries";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function mimeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

interface RouteContext {
  params: Promise<{ id: string; path?: string[] }>;
}

export async function GET(_req: NextRequest, ctx: RouteContext) {
  const { id, path: segments } = await ctx.params;

  const project = await getProjectById(id);
  if (!project?.path) {
    return new NextResponse("Project not found", { status: 404 });
  }

  const wikiRoot = path.resolve(project.path, ".claude", "html-wiki");
  const requestedRel = segments && segments.length > 0 ? segments.join("/") : "index.html";
  const candidate = path.resolve(wikiRoot, requestedRel);

  // Path traversal guard — must remain inside wikiRoot
  if (candidate !== wikiRoot && !candidate.startsWith(wikiRoot + path.sep)) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  let target = candidate;
  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      target = path.join(target, "index.html");
    }
    const data = await fs.readFile(target);
    return new NextResponse(data, {
      status: 200,
      headers: {
        "Content-Type": mimeFor(target),
        "Cache-Control": "no-store, max-age=0",
      },
    });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return new NextResponse("Not found", { status: 404 });
    }
    return new NextResponse("Internal error", { status: 500 });
  }
}
