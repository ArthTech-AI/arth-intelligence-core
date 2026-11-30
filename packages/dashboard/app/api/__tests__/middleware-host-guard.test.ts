// @vitest-environment node
/**
 * Dashboard DNS-rebinding guard (middleware.ts): Host allow-list on every
 * request, Origin check on state-changing requests and /api/admin/*.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { middleware, config } from "../../../middleware";

const ENV_KEYS = ["ARTH_IN_CONTAINER", "ARTH_ALLOWED_HOSTS"] as const;
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function req(path: string, headers: Record<string, string>, method = "GET"): NextRequest {
  return new NextRequest(new URL(path, "http://127.0.0.1:3000"), { method, headers });
}

/** NextResponse.next() carries this header; a refusal does not. */
const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";

describe("dashboard Host allow-list", () => {
  it.each(["evil.example", "evil.example:3100", "192.0.2.1:3000", "localhost.evil.example:3000"])(
    "refuses rebinding Host %s with 421",
    async (host) => {
      const res = middleware(req("/", { host }));
      expect(res.status).toBe(421);
      expect(await res.text()).toContain("DNS-rebinding guard");
    },
  );

  it("refuses a rebinding Host on the admin export and on API reads", () => {
    expect(middleware(req("/api/admin/export", { host: "evil.example:3100" })).status).toBe(421);
    expect(middleware(req("/api/traces", { host: "evil.example" })).status).toBe(421);
  });

  it.each(["127.0.0.1:3000", "localhost:3100", "localhost", "[::1]:3000", "127.0.0.1"])("accepts loopback Host %s", (host) => {
    expect(passed(middleware(req("/", { host })))).toBe(true);
  });

  it("refuses a request with no Host", () => {
    expect(middleware(req("/", {})).status).toBe(421);
  });

  it("accepts container-internal names in the Docker image only, on the sandbox callback paths only", () => {
    expect(middleware(req("/api/cloud-otlp/v1/traces", { host: "app:3000" }, "POST")).status).toBe(421);
    process.env.ARTH_IN_CONTAINER = "1";
    expect(passed(middleware(req("/api/cloud-otlp/v1/traces", { host: "app:3000" }, "POST")))).toBe(true);
    expect(passed(middleware(req("/api/cloud-runs/r1/complete", { host: "app:3000" }, "POST")))).toBe(true);
    expect(passed(middleware(req("/api/cloud-runs/r1/questions/q1", { host: "app:3000" })))).toBe(true);
    // Not a callback path: the dashboard UI, the admin export, other APIs.
    for (const path of ["/", "/sessions", "/api/admin/export", "/api/traces"]) {
      expect(middleware(req(path, { host: "app:3000" })).status).toBe(421);
      expect(middleware(req(path, { host: "arthai-intelligence:3000" })).status).toBe(421);
    }
    expect(middleware(req("/", { host: "evil.example" })).status).toBe(421);
  });

  it("refuses a container name from a browser (Sec-Fetch-Site or Origin) even on a callback path in the image", () => {
    process.env.ARTH_IN_CONTAINER = "1";
    for (const site of ["none", "same-origin", "cross-site"]) {
      expect(middleware(req("/api/cloud-runs/r1/complete", { host: "app:3000", "sec-fetch-site": site }, "POST")).status).toBe(421);
    }
    expect(middleware(req("/api/cloud-runs/r1/complete", { host: "app:3000", origin: "http://app:3000" }, "POST")).status).toBe(421);
    expect(middleware(req("/api/cloud-otlp/v1/traces", { host: "arth_intelligence:3000", origin: "http://localhost:3000" }, "POST")).status).toBe(421);
  });

  it("warns once about invalid ARTH_ALLOWED_HOSTS entries (IDNs must use xn--)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.ARTH_ALLOWED_HOSTS = "*.corp.example,bücher.example,ok.example";
    middleware(req("/", { host: "localhost" }));
    middleware(req("/", { host: "localhost" }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('"*.corp.example", "bücher.example"');
    expect(String(warn.mock.calls[0]?.[0])).toContain("xn--");
    process.env.ARTH_ALLOWED_HOSTS = "ok.example";
    middleware(req("/", { host: "localhost" }));
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("accepts exact ARTH_ALLOWED_HOSTS names and never a wildcard", () => {
    process.env.ARTH_ALLOWED_HOSTS = "arth.corp.example,*";
    expect(passed(middleware(req("/", { host: "arth.corp.example" })))).toBe(true);
    expect(middleware(req("/", { host: "evil.example" })).status).toBe(421);
    expect(middleware(req("/", { host: "x.arth.corp.example" })).status).toBe(421);
  });

  it("matches every path", () => {
    expect(config.matcher).toBe("/:path*");
  });
});

describe("dashboard Origin check", () => {
  it("refuses a cross-site Origin on POST (runs, server actions) and on the admin export GET", async () => {
    for (const origin of ["https://evil.example", "null", "http://192.0.2.1:3000"]) {
      const post = middleware(req("/api/runs/r1/cancel", { host: "localhost:3000", origin }, "POST"));
      expect(post.status).toBe(403);
      expect(await post.text()).toContain("cross-origin request refused");
      expect(middleware(req("/api/admin/export", { host: "localhost:3000", origin })).status).toBe(403);
      expect(middleware(req("/api/runs/r1", { host: "localhost:3000", origin }, "DELETE")).status).toBe(403);
    }
  });

  it("lets loopback Origins and no Origin through", () => {
    for (const origin of ["http://localhost:3000", "http://127.0.0.1:3100", "http://[::1]:3000"]) {
      expect(passed(middleware(req("/api/runs/r1/cancel", { host: "localhost:3000", origin }, "POST")))).toBe(true);
    }
    expect(passed(middleware(req("/api/cloud-runs/r1/complete", { host: "localhost:3000" }, "POST")))).toBe(true);
  });

  it("allows the reverse proxy's own Origin when its name is in ARTH_ALLOWED_HOSTS", () => {
    process.env.ARTH_ALLOWED_HOSTS = "arth.corp.example";
    const ok = req("/api/runs/r1/cancel", { host: "arth.corp.example", origin: "https://arth.corp.example" }, "POST");
    expect(passed(middleware(ok))).toBe(true);
  });

  it("refuses Sec-Fetch-Site cross-site / same-site on state-changing requests and the admin export", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const post = middleware(req("/api/runs/r1/cancel", { host: "localhost:3000", "sec-fetch-site": site }, "POST"));
      expect(post.status).toBe(403);
      expect(await post.text()).toContain("cross-site request refused");
      expect(middleware(req("/api/admin/export", { host: "localhost:3000", "sec-fetch-site": site })).status).toBe(403);
    }
    // The dashboard's own fetches are same-origin; a typed URL is none.
    expect(passed(middleware(req("/api/runs/r1/cancel", { host: "localhost:3000", "sec-fetch-site": "same-origin", origin: "http://localhost:3000" }, "POST")))).toBe(true);
    expect(passed(middleware(req("/api/admin/export", { host: "localhost:3000", "sec-fetch-site": "none" })))).toBe(true);
    // Not on ordinary GET pages.
    expect(passed(middleware(req("/sessions", { host: "localhost:3000", "sec-fetch-site": "cross-site" })))).toBe(true);
  });

  it("does not check Origin on ordinary GET pages (the Host rule covers rebinding)", () => {
    expect(passed(middleware(req("/sessions", { host: "localhost:3000", origin: "https://evil.example" })))).toBe(true);
  });
});
