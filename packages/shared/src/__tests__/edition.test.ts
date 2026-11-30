import { describe, it, expect } from "vitest";
import {
  CORE_CLIENT_KEYS,
  EXIT_CONFIG_REFUSED,
  TEAM_KEYS,
  formatTeamKeyRefusal,
  halfInstalledMessage,
  teamKeyHits,
  teamKeyRefusal,
} from "../edition.js";

const keysOf = (env: Record<string, string | undefined>): string[] => teamKeyHits(env).map((h) => h.key);

describe("TEAM_KEYS (D7)", () => {
  it("lists exactly the seven D7 keys in order", () => {
    expect(TEAM_KEYS.map((k) => k.key)).toEqual([
      "AUTH_ENABLED",
      "ARTH_ADMIN_TOKEN",
      "AUTH_JWT_SECRET",
      "AUTH_JWT_AUDIENCE",
      "AUTH_PRINCIPALS_JSON",
      "DEPLOYMENT",
      "ARTH_CLOUD_RUNS_ENABLED",
    ]);
  });

  it("exits 78 (EX_CONFIG)", () => {
    expect(EXIT_CONFIG_REFUSED).toBe(78);
  });
});

describe("teamKeyHits", () => {
  it("returns no hits for an empty env", () => {
    expect(teamKeyHits({})).toEqual([]);
    expect(teamKeyRefusal({})).toBeNull();
  });

  it.each([
    ["AUTH_ENABLED", "true"],
    ["ARTH_ADMIN_TOKEN", "x"],
    ["AUTH_JWT_SECRET", "x"],
    ["AUTH_JWT_AUDIENCE", "x"],
    ["AUTH_PRINCIPALS_JSON", "[]"],
    ["DEPLOYMENT", "cloud"],
    ["ARTH_CLOUD_RUNS_ENABLED", "1"],
  ])("%s=%s trips on its own", (key, value) => {
    expect(keysOf({ [key]: value })).toEqual([key]);
    expect(teamKeyRefusal({ [key]: value })).not.toBeNull();
  });

  it("treats empty and whitespace-only values as unset", () => {
    const env: Record<string, string> = {};
    for (const { key } of TEAM_KEYS) env[key] = "";
    expect(teamKeyHits(env)).toEqual([]);
    for (const { key } of TEAM_KEYS) env[key] = " \t\n ";
    expect(teamKeyHits(env)).toEqual([]);
  });

  it("treats undefined values as unset", () => {
    expect(teamKeyHits({ AUTH_ENABLED: undefined, ARTH_ADMIN_TOKEN: undefined })).toEqual([]);
  });

  it("ignores non-string env values instead of throwing", () => {
    const env = { AUTH_ENABLED: true, ARTH_ADMIN_TOKEN: 123, AUTH_JWT_SECRET: {}, DEPLOYMENT: null, AUTH_JWT_AUDIENCE: ["x"] } as unknown as Record<string, string>;
    expect(() => teamKeyHits(env)).not.toThrow();
    expect(teamKeyHits(env)).toEqual([]);
  });

  it("trims values before applying the rule", () => {
    expect(keysOf({ AUTH_ENABLED: "  true  " })).toEqual(["AUTH_ENABLED"]);
  });

  it("AUTH_ENABLED trips only on true (case-insensitive)", () => {
    expect(keysOf({ AUTH_ENABLED: "TRUE" })).toEqual(["AUTH_ENABLED"]);
    expect(keysOf({ AUTH_ENABLED: "false" })).toEqual([]);
    expect(keysOf({ AUTH_ENABLED: "1" })).toEqual([]);
    expect(keysOf({ AUTH_ENABLED: "yes" })).toEqual([]);
  });

  it.each(["1", "true", "TRUE", "yes", "Yes", "on", "ON"])("ARTH_CLOUD_RUNS_ENABLED=%s trips", (v) => {
    expect(keysOf({ ARTH_CLOUD_RUNS_ENABLED: v })).toEqual(["ARTH_CLOUD_RUNS_ENABLED"]);
  });

  it.each(["0", "false", "no", "off", "enabled", "2"])("ARTH_CLOUD_RUNS_ENABLED=%s does not trip", (v) => {
    expect(keysOf({ ARTH_CLOUD_RUNS_ENABLED: v })).toEqual([]);
  });

  it.each(["cloud", "production", "CLOUD", "Production"])("DEPLOYMENT=%s trips", (v) => {
    expect(keysOf({ DEPLOYMENT: v })).toEqual(["DEPLOYMENT"]);
  });

  it.each(["dev", "development", "local", "staging", "cloudy"])("DEPLOYMENT=%s does not trip", (v) => {
    expect(keysOf({ DEPLOYMENT: v })).toEqual([]);
  });

  it("never trips on the outbound client keys", () => {
    const env: Record<string, string> = {};
    for (const key of CORE_CLIENT_KEYS) env[key] = "some-credential";
    expect(CORE_CLIENT_KEYS).toHaveLength(3);
    expect(teamKeyHits(env)).toEqual([]);
    expect(teamKeyRefusal(env)).toBeNull();
  });

  it("never trips on ARTH_ALLOWED_HOSTS (D11)", () => {
    expect(teamKeyHits({ ARTH_ALLOWED_HOSTS: "arth.example.com,localhost" })).toEqual([]);
  });

  it("reports multiple hits in TEAM_KEYS order regardless of env order", () => {
    const env = {
      ARTH_CLOUD_RUNS_ENABLED: "on",
      DEPLOYMENT: "cloud",
      AUTH_JWT_SECRET: "s",
      AUTH_ENABLED: "true",
    };
    expect(keysOf(env)).toEqual(["AUTH_ENABLED", "AUTH_JWT_SECRET", "DEPLOYMENT", "ARTH_CLOUD_RUNS_ENABLED"]);
  });
});

describe("formatTeamKeyRefusal (D6/D9)", () => {
  it("matches the exact text block, showing rules and never values", () => {
    const env = {
      AUTH_ENABLED: "true",
      ARTH_ADMIN_TOKEN: "tok-secret-1",
      AUTH_JWT_SECRET: "jwt-secret-2",
      AUTH_JWT_AUDIENCE: "aud-3",
      AUTH_PRINCIPALS_JSON: '[{"token":"t4"}]',
      DEPLOYMENT: "production",
      ARTH_CLOUD_RUNS_ENABLED: "yes",
    };
    expect(teamKeyRefusal(env)).toBe(
      [
        "error: team settings found, but this is the core edition.",
        "  AUTH_ENABLED  (true)",
        "  ARTH_ADMIN_TOKEN  (set)",
        "  AUTH_JWT_SECRET  (set)",
        "  AUTH_JWT_AUDIENCE  (set)",
        "  AUTH_PRINCIPALS_JSON  (set)",
        "  DEPLOYMENT  (cloud or production)",
        "  ARTH_CLOUD_RUNS_ENABLED  (on)",
        "Remove these from your environment or config, or use the team image. Your data is untouched.",
      ].join("\n"),
    );
  });

  it("appends the optional where per hit", () => {
    const out = formatTeamKeyRefusal([{ key: "AUTH_ENABLED", where: "docker-compose.yml: services.arth" }, { key: "DEPLOYMENT" }]);
    expect(out).toContain("  AUTH_ENABLED  (true)  [docker-compose.yml: services.arth]\n");
    expect(out).toContain("  DEPLOYMENT  (cloud or production)\n");
  });

  it("drops keys that are not in TEAM_KEYS instead of echoing them", () => {
    const out = formatTeamKeyRefusal([{ key: "EVIL\nerror: fake" }, { key: "AUTH_ENABLED" }]);
    expect(out).not.toContain("EVIL");
    expect(out).not.toContain("fake");
    expect(out).toContain("  AUTH_ENABLED  (true)\n");
  });

  it("strips ESC, newlines and other control chars from where", () => {
    const out = formatTeamKeyRefusal([{ key: "AUTH_ENABLED", where: "a\u001b[31m\nfake: line\r\u0085\u007fz" }]);
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u001b\r\u0085\u007f]/);
    expect(out.split("\n")).toHaveLength(3);
    expect(out).toContain("  AUTH_ENABLED  (true)  [a[31mfake: linez]\n");
  });

  it("strips zero-width and bidi format characters from where", () => {
    const fmt = "\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
    const out = formatTeamKeyRefusal([{ key: "AUTH_ENABLED", where: `.e${fmt}nv` }]);
    expect(out).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(out).toContain("  AUTH_ENABLED  (true)  [.env]\n");
  });

  it("caps where at 200 chars with an ellipsis", () => {
    const out = formatTeamKeyRefusal([{ key: "AUTH_ENABLED", where: "x".repeat(500) }]);
    expect(out).toContain(`[${"x".repeat(200)}...]`);
    expect(out).not.toContain("x".repeat(201));
    expect(formatTeamKeyRefusal([{ key: "AUTH_ENABLED", where: "y".repeat(200) }])).toContain(`[${"y".repeat(200)}]`);
  });

  it("omits where when it is empty after sanitising or not a string", () => {
    expect(formatTeamKeyRefusal([{ key: "AUTH_ENABLED", where: "\u001b\n" }])).toContain("  AUTH_ENABLED  (true)\n");
    expect(formatTeamKeyRefusal([{ key: "AUTH_ENABLED", where: 42 as unknown as string }])).toContain("  AUTH_ENABLED  (true)\n");
  });

  it("never prints any value substring (fuzz)", () => {
    // Deterministic LCG so a failure is reproducible.
    let seed = 0x2545f491;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_=+/";
    const randomValue = (): string => {
      let s = "Z"; // sentinel prefix: unlikely to occur in the fixed text
      const len = 12 + (next() % 20);
      for (let i = 0; i < len; i++) s += alphabet[next() % alphabet.length];
      return s;
    };
    for (let round = 0; round < 200; round++) {
      const env: Record<string, string> = {
        AUTH_ENABLED: "true",
        DEPLOYMENT: "cloud",
        ARTH_CLOUD_RUNS_ENABLED: "on",
      };
      const secretValues: string[] = [];
      for (const key of ["ARTH_ADMIN_TOKEN", "AUTH_JWT_SECRET", "AUTH_JWT_AUDIENCE", "AUTH_PRINCIPALS_JSON"]) {
        const v = randomValue();
        env[key] = v;
        secretValues.push(v);
      }
      const out = teamKeyRefusal(env) as string;
      for (const v of secretValues) {
        expect(out).not.toContain(v);
        expect(out).not.toContain(v.slice(1, 9));
      }
    }
  });
});

describe("halfInstalledMessage (EC-6)", () => {
  it("renders the actionable half-installed block", () => {
    expect(halfInstalledMessage("ee 0.2.0 does not match core 0.1.0: pull matching tags")).toBe(
      "error: team edition files are incomplete: ee 0.2.0 does not match core 0.1.0: pull matching tags. Reinstall the team image, or use the core image to run without team features.",
    );
  });
});
