/**
 * @arth/shared local-only compose helpers — the scanner the repo guard uses and
 * the migration `arth otel-setup` applies to an installed ~/.arthai compose
 * (PR #268 review BLOCKER 1: existing installs stayed LAN-exposed).
 *
 * Does NOT require a database.
 */

import { describe, it, expect } from "vitest";
import {
  isLoopbackHost,
  parseShortPortMapping,
  scanComposePorts,
  migrateComposePorts,
} from "@arth/shared";

/** The `ports:` shape every pre-#268 install has (otel-setup template + production compose). */
const OLD_INSTALL = `services:
  db:
    image: postgres:15-alpine
    container_name: arthai-db
  app:
    image: arthai/intelligence:latest
    container_name: arthai-intelligence
    restart: unless-stopped
    ports: ["4319:4319", "3100:3000"]
    environment:
      DATABASE_URL: postgres://arth:arth@db:5432/arth_engine   # keep: 5432:5432 in a comment
  watchtower:
    image: containrrr/watchtower
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    command: --interval 86400 --cleanup arthai-intelligence
volumes:
  arthai_data:
`;

describe("isLoopbackHost", () => {
  it.each([
    ["127.0.0.1", true],
    ["localhost", true],
    ["::1", true],
    ["[::1]", true],
    ["127.0.0.100", false],
    ["localhost.evil.com", false],
    ["0.0.0.0", false],
    ["::", false],
    ["", false],
  ])("%s → %s", (h, ok) => expect(isLoopbackHost(h)).toBe(ok));
});

describe("parseShortPortMapping", () => {
  it("parses ip/host/container/proto, ranges and interpolation", () => {
    expect(parseShortPortMapping('"127.0.0.1:4319:4319/tcp"')).toEqual({ ip: "127.0.0.1", hostPort: "4319", containerPort: "4319", proto: "/tcp" });
    expect(parseShortPortMapping("3000")).toEqual({ containerPort: "3000", proto: "" });
    expect(parseShortPortMapping("${P:-3100}:3000")).toEqual({ hostPort: "${P:-3100}", containerPort: "3000", proto: "" });
    expect(parseShortPortMapping("[::1]:80:80")).toEqual({ ip: "::1", hostPort: "80", containerPort: "80", proto: "" });
    expect(parseShortPortMapping("not a port")).toBeNull();
  });
});

describe("scanComposePorts", () => {
  it("finds the old install's two inline entries and nothing in comments or volumes", () => {
    const entries = scanComposePorts(OLD_INSTALL);
    expect(entries.map((e) => [e.line, e.raw, e.loopback])).toEqual([
      [9, '"4319:4319"', false],
      [9, '"3100:3000"', false],
    ]);
  });

  it("does not treat TypeScript `ports:` type annotations as compose", () => {
    expect(scanComposePorts("interface X {\n  ports: number[];\n}\n")).toEqual([]);
  });
});

describe("migrateComposePorts", () => {
  it("rewrites ONLY the offending port tokens of an old install", () => {
    const r = migrateComposePorts(OLD_INSTALL);
    expect(r.changes).toEqual([
      {
        line: 9,
        before: '    ports: ["4319:4319", "3100:3000"]',
        after: '    ports: ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]',
      },
    ]);
    expect(r.unfixable).toEqual([]);
    // Nothing else changed: every other line is byte-identical.
    const before = OLD_INSTALL.split("\n");
    const after = r.text.split("\n");
    expect(after).toHaveLength(before.length);
    after.forEach((l, i) => {
      if (i !== 8) expect(l).toBe(before[i]);
    });
  });

  it("leaves an already-loopback document byte-identical (same string, no changes)", () => {
    const fixed = migrateComposePorts(OLD_INSTALL).text;
    const again = migrateComposePorts(fixed);
    expect(again.changes).toEqual([]);
    expect(again.text).toBe(fixed);
  });

  it("migrates block lists, 0.0.0.0, LAN IPs, container-only and single quotes", () => {
    const src = "    ports:\n      - \"4319:4319\"\n      - 0.0.0.0:3000:3000\n      - '192.168.1.5:80:80'\n      - \"9000\"\n";
    const r = migrateComposePorts(src);
    expect(r.text).toBe(
      "    ports:\n      - \"127.0.0.1:4319:4319\"\n      - \"127.0.0.1:3000:3000\"\n      - '127.0.0.1:80:80'\n      - \"127.0.0.1::9000\"\n",
    );
  });

  it("sets or inserts host_ip for long syntax, bounded to the item", () => {
    const src = "    ports:\n      - target: 3000\n        published: 3000\n      - target: 4319\n        published: 4319\n        host_ip: 0.0.0.0\n";
    const r = migrateComposePorts(src);
    expect(r.text).toBe(
      "    ports:\n      - target: 3000\n        host_ip: 127.0.0.1\n        published: 3000\n      - target: 4319\n        published: 4319\n        host_ip: 127.0.0.1\n",
    );
    expect(scanComposePorts(r.text).every((e) => e.loopback)).toBe(true);
  });

  it("reports network_mode: host as unfixable instead of guessing", () => {
    const r = migrateComposePorts("  app:\n    network_mode: host\n");
    expect(r.changes).toEqual([]);
    expect(r.unfixable.map((e) => e.kind)).toEqual(["network-host"]);
  });
});

// ── PR #268 re-review (8cdffeb) — each case below failed or slipped through on 8cdffeb ──

describe("migrateComposePorts — fail closed on what it cannot rewrite", () => {
  it("never rewrites a lone ${VAR} token (\"${ARTH_PORTS:-4319:4319}\" became invalid 127.0.0.1::${…})", () => {
    const src = 'services:\n  arth:\n    ports:\n      - "${ARTH_PORTS:-4319:4319}"\n';
    const r = migrateComposePorts(src);
    expect(r.text).toBe(src);
    expect(r.changes).toEqual([]);
    expect(r.unfixable.map((e) => e.raw)).toEqual(['"${ARTH_PORTS:-4319:4319}"']);
    expect(parseShortPortMapping("${ARTH_PORTS:-4319:4319}")).toBeNull();
  });

  it("rewrites a quoted \"host_ip\" key in place instead of adding a duplicate host_ip", () => {
    const src = 'services:\n  arth:\n    ports:\n      - target: 3000\n        "host_ip": 0.0.0.0\n        published: 3000\n';
    const r = migrateComposePorts(src);
    expect(r.text).toBe('services:\n  arth:\n    ports:\n      - target: 3000\n        "host_ip": 127.0.0.1\n        published: 3000\n');
    expect(r.text.match(/host_ip/g)).toHaveLength(1);
  });

  it("inserts host_ip with the file's CRLF line ending", () => {
    const src = "services:\r\n  arth:\r\n    ports:\r\n      - target: 3000\r\n        published: 3000\r\n";
    const r = migrateComposePorts(src);
    expect(r.text).toBe("services:\r\n  arth:\r\n    ports:\r\n      - target: 3000\r\n        host_ip: 127.0.0.1\r\n        published: 3000\r\n");
  });
});

describe("scanComposePorts — strict mode classifies or fails closed", () => {
  it("reads compose JSON stored in a .yml (JSON is YAML)", () => {
    const src = '{"services": {"arth": {"image": "alpine", "ports": ["4319:4319", "127.0.0.1:3100:3000"]}}}\n';
    expect(scanComposePorts(src)).toEqual([]); // non-strict (source files): unchanged behaviour
    const e = scanComposePorts(src, { strict: true });
    expect(e.map((x) => [x.raw, x.loopback])).toEqual([
      ['"4319:4319"', false],
      ['"127.0.0.1:3100:3000"', true],
    ]);
    expect(migrateComposePorts(src).text).toBe(
      '{"services": {"arth": {"image": "alpine", "ports": ["127.0.0.1:4319:4319", "127.0.0.1:3100:3000"]}}}\n',
    );
  });

  it("sees through !override / !!seq tags", () => {
    const src = 'services:\n  b:\n    ports: !override\n      - "9999:9999"\n  c:\n    ports: !!seq\n      - "8000:8000"\n';
    const r = migrateComposePorts(src);
    expect(r.text).toBe('services:\n  b:\n    ports: !override\n      - "127.0.0.1:9999:9999"\n  c:\n    ports: !!seq\n      - "127.0.0.1:8000:8000"\n');
  });

  it("handles `-` alone on its line followed by long syntax", () => {
    const src = "services:\n  arth:\n    ports:\n      -\n        target: 3000\n        published: 3000\n";
    const r = migrateComposePorts(src);
    expect(r.text).toBe("services:\n  arth:\n    ports:\n      -\n        target: 3000\n        host_ip: 127.0.0.1\n        published: 3000\n");
  });

  it("reports flow maps, mid-line ports keys, complex keys, block-scalar items and odd values as unknown", () => {
    const cases = [
      'services:\n  app: {"image": "x", "ports": ["3000:3000"]}\n',
      "services:\n  app:\n    ? ports\n    : - \"3000:3000\"\n",
      "services:\n  app:\n    ports:\n      - >-\n        4319:4319\n",
      "services:\n  app:\n    ports: |\n      - 3000:3000\n",
      "services:\n  app:\n    ports: {}\n",
      "services:\n  app:\n    network_mode: ${NET}\n",
    ];
    for (const src of cases) {
      const e = scanComposePorts(src, { strict: true });
      expect(e.length, src).toBeGreaterThan(0);
      expect(e.every((x) => !x.loopback), src).toBe(true);
      expect(migrateComposePorts(src).text, src).toBe(src);
      expect(migrateComposePorts(src).unfixable.length, src).toBeGreaterThan(0);
    }
  });

  it("skips block-scalar text (a `ports:` inside `command: |` is not a publication)", () => {
    const src = 'services:\n  arth:\n    command: |\n      ports:\n        - "1:1"\n    ports:\n      - "4319:4319"\n';
    const r = migrateComposePorts(src);
    expect(r.text).toBe('services:\n  arth:\n    command: |\n      ports:\n        - "1:1"\n    ports:\n      - "127.0.0.1:4319:4319"\n');
    expect(r.changes).toHaveLength(1);
  });

  it("ignores `ports:` inside quoted strings", () => {
    const src = "services:\n  a:\n    command: [\"sh\", \"-c\", \"echo 'ports: 3000:3000'\"]\n";
    expect(scanComposePorts(src, { strict: true })).toEqual([]);
  });

  it("treats a ${X:-127.0.0.1} host IP as loopback, but not ${X-127.0.0.1} or ${X:-0.0.0.0}", () => {
    expect(scanComposePorts('    ports:\n      - "${HOST_IP:-127.0.0.1}:3000:3000"\n')[0].loopback).toBe(true);
    expect(scanComposePorts('    ports:\n      - "${HOST_IP-127.0.0.1}:3000:3000"\n')[0].loopback).toBe(false);
    expect(scanComposePorts('    ports:\n      - "${HOST_IP:-0.0.0.0}:3000:3000"\n')[0].loopback).toBe(false);
    const long = "    ports:\n      - target: 3000\n        host_ip: ${BIND:-127.0.0.1}\n";
    expect(scanComposePorts(long)[0].loopback).toBe(true);
    expect(migrateComposePorts(long).text).toBe(long);
  });
});

describe("scanComposePorts — service and container-port attribution", () => {
  it("attributes each publication to its service and container port; anchors outside services: have none", () => {
    const src =
      'x-ports: &dbports\n  - "5432:5432"\nservices:\n  app:\n    image: x\n    ports: ["4319:4319", "3100:3000"]\n' +
      "    expose:\n      - \"9\"\n  db:\n    ports: *dbports\n  side:\n    ports:\n      - target: 4319\n        published: 4319\n";
    expect(scanComposePorts(src, { strict: true }).map((e) => [e.service, e.containerPort])).toEqual([
      [undefined, "5432"],
      ["app", "4319"],
      ["app", "3000"],
      ["side", "4319"],
    ]);
  });
});
