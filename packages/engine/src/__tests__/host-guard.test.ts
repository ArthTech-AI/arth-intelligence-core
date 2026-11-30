/**
 * DNS-rebinding / Host-header guard (server/host-guard.ts) on the REAL server
 * `app`, plus one test over a real 127.0.0.1 socket (the Host header a browser
 * sends after rebinding is set on the wire, which `app.request` cannot fake
 * for the URL).
 *
 * DB-free: refusals short-circuit before any handler; accepted requests use
 * /health (liveness; /api/health is readiness and queries the DB) or an OTLP body the handler rejects as malformed (400) before it
 * touches Postgres, which proves the request got past the guard.
 */

import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { serve } from "@hono/node-server";
import { app } from "../server.js";
import { allowedHostsWarning } from "../server/host-guard.js";
import { isAllowedHost, isAllowedOrigin, isCrossSiteFetch, parseAllowedHosts, parseHostHeader } from "@arth/shared";

const ENV_KEYS = ["ARTH_IN_CONTAINER", "ARTH_ALLOWED_HOSTS", "AUTH_ENABLED"] as const;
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

const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });

/** A JSON OTLP trace POST that passes the guard and fails validation (400) without DB I/O. */
const tracePost = (headers: Record<string, string> = {}) =>
  app.request("/v1/traces", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ notResourceSpans: [] }),
  });

describe("Host allow-list (every route, before any handler)", () => {
  it.each(["evil.example", "evil.example:4319", "192.0.2.1:4319", "localhost.evil.example", "127.0.0.1.evil.example", "0.0.0.0:4319"])(
    "refuses rebinding Host %s with 421 and a plain-text message",
    async (host) => {
      const res = await get("/health", { Host: host });
      expect(res.status).toBe(421);
      expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(await res.text()).toContain("DNS-rebinding guard");
    },
  );

  it("refuses a rebinding Host on ingest and on reads too", async () => {
    expect((await tracePost({ Host: "evil.example" })).status).toBe(421);
    expect((await get("/api/traces", { Host: "evil.example:4319" })).status).toBe(421);
    expect((await get("/api/stream/sessions", { Host: "evil.example" })).status).toBe(421);
  });

  it.each(["127.0.0.1", "127.0.0.1:4319", "localhost", "localhost:4319", "LOCALHOST:4319", "[::1]", "[::1]:4319"])(
    "accepts loopback Host %s",
    async (host) => {
      const res = await get("/health", { Host: host });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    },
  );

  it.each(["", "::1", "[::1", "localhost:abc", "user@localhost", "localhost/x", "local host"])(
    "refuses malformed Host %j",
    (host) => {
      expect(isAllowedHost(host, {})).toBe(false);
    },
  );

  it("refuses a rebinding Host over a real 127.0.0.1 socket", async () => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const { port } = server.address() as AddressInfo;
    const send = (host: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: "/health", headers: { Host: host } }, (res) => {
          let body = "";
          res.on("data", (d: Buffer) => (body += d.toString()));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    try {
      const evil = await send(`evil.example:${port}`);
      expect(evil.status).toBe(421);
      expect(evil.body).toContain("DNS-rebinding guard");
      expect((await send(`127.0.0.1:${port}`)).status).toBe(200);
      expect((await send(`localhost:${port}`)).status).toBe(200);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("missing Host header (fail closed)", () => {
  /** Raw HTTP over a real 127.0.0.1 socket: the only way to omit Host (HTTP/1.0) or send absolute-form. */
  async function raw(lines: (port: number) => string): Promise<string> {
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const { port } = server.address() as AddressInfo;
    try {
      return await new Promise<string>((resolve, reject) => {
        const sock = net.connect(port, "127.0.0.1", () => sock.end(lines(port)));
        let buf = "";
        sock.on("data", (d: Buffer) => (buf += d.toString()));
        sock.on("close", () => resolve(buf.split("\r\n")[0] ?? ""));
        sock.on("error", reject);
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  it("refuses an origin-form request with no Host (HTTP/1.0) with 421", async () => {
    expect(await raw(() => "GET /health HTTP/1.0\r\n\r\n")).toBe("HTTP/1.1 421 Misdirected Request");
  });

  it("accepts an absolute-form request with no Host only when its URL host is allowed", async () => {
    expect(await raw((p) => `GET http://127.0.0.1:${p}/health HTTP/1.0\r\n\r\n`)).toBe("HTTP/1.1 200 OK");
    expect(await raw(() => "GET http://evil.example/health HTTP/1.0\r\n\r\n")).toBe("HTTP/1.1 421 Misdirected Request");
  });

  it("refuses an absolute-form target naming another host even with a loopback Host header", async () => {
    expect(await raw((p) => `GET http://evil.example/health HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nConnection: close\r\n\r\n`)).toBe(
      "HTTP/1.1 421 Misdirected Request",
    );
  });
});

describe("container-internal hosts (ARTH_IN_CONTAINER=1 only)", () => {
  const internal = ["app:3000", "arthai-intelligence:4319", "arth_intelligence:4319"];

  it.each(internal)("refuses %s outside the Docker image", async (host) => {
    expect((await get("/health", { Host: host })).status).toBe(421);
  });

  it.each(internal)("accepts %s inside the Docker image", async (host) => {
    process.env.ARTH_IN_CONTAINER = "1";
    expect((await get("/health", { Host: host })).status).toBe(200);
  });

  it.each(internal)("refuses %s with Sec-Fetch-Site (a host browser) even inside the Docker image", async (host) => {
    process.env.ARTH_IN_CONTAINER = "1";
    for (const site of ["none", "same-origin", "cross-site"]) {
      expect((await get("/health", { Host: host, "Sec-Fetch-Site": site })).status).toBe(421);
    }
  });

  it.each(internal)("refuses %s with an Origin even inside the Docker image", async (host) => {
    process.env.ARTH_IN_CONTAINER = "1";
    expect((await get("/health", { Host: host, Origin: `http://${host}` })).status).toBe(421);
    expect((await get("/health", { Host: host, Origin: "http://localhost:3000" })).status).toBe(421);
  });

  it("still refuses a rebinding Host inside the Docker image", async () => {
    process.env.ARTH_IN_CONTAINER = "1";
    expect((await get("/health", { Host: "evil.example" })).status).toBe(421);
  });

  it("an OTLP export from arth-memory (Host arthai-intelligence:4319, no Origin) reaches the handler in-container", async () => {
    process.env.ARTH_IN_CONTAINER = "1";
    const res = await tracePost({ Host: "arthai-intelligence:4319" });
    expect(res.status).toBe(400); // the handler's own validation, past the guard
    expect(await res.json()).toEqual({ error: "Missing resourceSpans array" });
  });
});

describe("ARTH_ALLOWED_HOSTS (reverse proxy)", () => {
  it("accepts an exact listed hostname on any port, case-insensitively", async () => {
    process.env.ARTH_ALLOWED_HOSTS = "arth.corp.example, Proxy.Corp.Example";
    expect((await get("/health", { Host: "arth.corp.example" })).status).toBe(200);
    expect((await get("/health", { Host: "arth.corp.example:443" })).status).toBe(200);
    expect((await get("/health", { Host: "proxy.corp.example:8080" })).status).toBe(200);
  });

  it("is exact: subdomains, suffixes and other names stay refused", async () => {
    process.env.ARTH_ALLOWED_HOSTS = "arth.corp.example";
    expect((await get("/health", { Host: "evil.arth.corp.example" })).status).toBe(421);
    expect((await get("/health", { Host: "arth.corp.example.evil.example" })).status).toBe(421);
    expect((await get("/health", { Host: "evil.example" })).status).toBe(421);
  });

  it("never accepts a wildcard (or a port, scheme or leading dot); those entries are ignored and warned about", async () => {
    process.env.ARTH_ALLOWED_HOSTS = "*, *.corp.example, .corp.example, arth.corp.example:443, https://x.example";
    expect(parseAllowedHosts(process.env.ARTH_ALLOWED_HOSTS).hosts).toEqual([]);
    for (const host of ["evil.example", "a.corp.example", "x.example", "arth.corp.example"]) {
      expect((await get("/health", { Host: host })).status).toBe(421);
    }
    expect(allowedHostsWarning(process.env)).toContain('"*"');
    expect(allowedHostsWarning({ ARTH_ALLOWED_HOSTS: "bücher.example" })).toContain("xn--");
    expect(isAllowedHost("xn--bcher-kva.example", { ARTH_ALLOWED_HOSTS: "xn--bcher-kva.example" })).toBe(true);
    expect(allowedHostsWarning({ ARTH_ALLOWED_HOSTS: "arth.corp.example" })).toBeNull();
  });

  it("does not let a listed name through on ingest with a browser Origin", async () => {
    process.env.ARTH_ALLOWED_HOSTS = "arth.corp.example";
    const res = await tracePost({ Host: "arth.corp.example", Origin: "https://arth.corp.example" });
    expect(res.status).toBe(403);
  });
});

describe("Origin on ingest routes (every /v1/* and /api/ingest/jsonl)", () => {
  it.each(["/v1/traces", "/v1/metrics", "/v1/logs", "/api/ingest/jsonl"])(
    "refuses a browser Origin on %s with 403 (the #270 /v1/logs contract)",
    async (path) => {
      for (const origin of ["https://evil.example", "null", "http://localhost:3000"]) {
        const res = await app.request(path, {
          method: "POST",
          headers: { Host: "127.0.0.1:4319", Origin: origin, "Content-Type": "application/json" },
          body: "{}",
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "Requests carrying an Origin header are refused" });
      }
    },
  );

  it("accepts an OTLP export without an Origin header (JSON and protobuf content types)", async () => {
    const json = await tracePost({ Host: "localhost:4319" });
    expect(json.status).toBe(400);
    expect(await json.json()).toEqual({ error: "Missing resourceSpans array" });

    const pb = await app.request("/v1/traces", {
      method: "POST",
      headers: { Host: "127.0.0.1:4319", "Content-Type": "application/x-protobuf" },
      body: new Uint8Array([0xff, 0xff, 0xff]),
    });
    expect(pb.status).toBe(400);
    expect(await pb.json()).toEqual({ error: "Invalid protobuf body" });
  });
});

describe("Origin on other state-changing routes", () => {
  const merge = (origin?: string) =>
    app.request("/api/sessions/s-1/segments/merge", {
      method: "POST",
      headers: { Host: "localhost:4319", "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
      body: "not json",
    });

  it("refuses a non-loopback browser Origin with 403 before the handler", async () => {
    for (const origin of ["https://evil.example", "null", "http://192.0.2.1:3000", "http://localhost.evil.example"]) {
      const res = await merge(origin);
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("cross-origin request refused");
    }
  });

  it("lets a loopback Origin and no Origin reach the handler", async () => {
    for (const origin of [undefined, "http://localhost:3000", "http://127.0.0.1:3100", "http://[::1]:3000"]) {
      expect((await merge(origin)).status).not.toBe(403);
    }
  });

  it("isAllowedOrigin: loopback and ARTH_ALLOWED_HOSTS only, never container names or non-http schemes", () => {
    expect(isAllowedOrigin("http://localhost:3000", {})).toBe(true);
    expect(isAllowedOrigin("https://arth.corp.example", { ARTH_ALLOWED_HOSTS: "arth.corp.example" })).toBe(true);
    expect(isAllowedOrigin("http://app:3000", { ARTH_IN_CONTAINER: "1" })).toBe(false);
    expect(isAllowedOrigin("file://localhost", {})).toBe(false);
    expect(isAllowedOrigin("null", {})).toBe(false);
  });

  it("GET reads with a cross-site Origin are not refused by the Origin rule (the Host rule covers rebinding)", async () => {
    expect((await get("/health", { Host: "localhost:4319", Origin: "https://evil.example" })).status).toBe(200);
  });
});

describe("Sec-Fetch-Site on state-changing requests", () => {
  const post = (path: string, site: string) =>
    app.request(path, {
      method: "POST",
      headers: { Host: "localhost:4319", "Sec-Fetch-Site": site, "Content-Type": "application/json" },
      body: "not json",
    });

  it("refuses cross-site and same-site (a page on another localhost port) with 403", async () => {
    for (const site of ["cross-site", "same-site", "Cross-Site"]) {
      for (const path of ["/api/sessions/s-1/segments/merge", "/v1/traces", "/api/evaluations/attempts"]) {
        const res = await post(path, site);
        expect(res.status).toBe(403);
        expect(await res.text()).toContain("cross-site request refused");
      }
    }
  });

  it("lets same-origin and none through to the handler", async () => {
    for (const site of ["same-origin", "none"]) expect((await post("/api/sessions/s-1/segments/merge", site)).status).not.toBe(403);
  });

  it("does not apply to GET reads (the Host rule covers rebinding)", async () => {
    expect((await get("/health", { Host: "localhost:4319", "Sec-Fetch-Site": "cross-site" })).status).toBe(200);
    expect(isCrossSiteFetch(undefined)).toBe(false);
  });
});

describe("/v1/traces and /v1/metrics Content-Type", () => {
  it.each(["/v1/traces", "/v1/metrics"])("%s refuses non-OTLP content types with 415", async (path) => {
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/protobuf"]) {
      const res = await app.request(path, { method: "POST", headers: { Host: "127.0.0.1", "Content-Type": ct }, body: "{}" });
      expect(res.status).toBe(415);
    }
  });

  it("refuses a compressed body with 415, like /v1/logs", async () => {
    const res = await tracePost({ Host: "127.0.0.1", "Content-Encoding": "gzip" });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({
      error: "Content-Encoding gzip not supported; set OTEL_EXPORTER_OTLP_COMPRESSION=none",
    });
  });

  it("accepts application/json with a charset parameter", async () => {
    const res = await tracePost({ Host: "127.0.0.1", "Content-Type": "application/json; charset=utf-8" });
    expect(res.status).toBe(400); // validation, so the type was accepted
  });
});

describe("parseHostHeader", () => {
  it("strips the port and brackets and lower-cases", () => {
    expect(parseHostHeader("LocalHost:3000")).toBe("localhost");
    expect(parseHostHeader("[::1]:4319")).toBe("::1");
    expect(parseHostHeader("127.0.0.1")).toBe("127.0.0.1");
    expect(parseHostHeader(undefined)).toBeNull();
  });
});
