/**
 * Personal home-directory path guard (scripts/check-personal-paths.ts).
 *
 * No tracked file may carry a real person's home-directory path, in any of
 * its encodings: it leaked into shipped comments and the public image before.
 *
 *   1. Repo gate: no tracked file has such a path.
 *   2. Detector fixtures: every form is a hit for a real-looking name, and the
 *      placeholder names are not, so the gate cannot go green by matching
 *      nothing.
 *   3. Optional owner tokens (PERSONAL_DENYLIST): plain and base64 forms are
 *      hits, reported by number, and the exempt files are skipped.
 *   4. The image-layer scanner uses the same pattern and names.
 *
 * Does NOT require a database.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

import {
  FAKE_NAMES,
  PERSONAL_PATH_PATTERN,
  REPO_ROOT,
  formatHits,
  isFakeName,
  listTrackedFiles,
  parseDenylist,
  scanRepo,
  redactHit,
  scanText,
  scanTokens,
} from "../../../../scripts/check-personal-paths.js";

// Fixtures are assembled at runtime so this file does not trip the repo gate.
const US = "Us" + "ers";
const HO = "ho" + "me";
const BS = "\\";

describe("personal path guard — repo gate", () => {
  it("finds no personal home-directory path in tracked files", () => {
    const hits = scanRepo();
    expect(hits, `personal paths:\n${formatHits(hits)}`).toEqual([]);
  });

  it("scans the file that leaked into the image before", () => {
    expect(listTrackedFiles()).toContain("packages/shared/src/owner-registry.ts");
  });
});

describe("personal path guard — every form is caught", () => {
  const forms: Array<[string, string]> = [
    ["POSIX", `/${US}/jdoe42/repo`],
    ["Windows", `C:${BS}${US}${BS}jdoe42${BS}repo`],
    ["Windows, escaped", `"C:${BS}${BS}${US}${BS}${BS}jdoe42"`],
    ["JSON-escaped", `"${BS}/${US}${BS}/jdoe42${BS}/repo"`],
    ["URL-encoded", `?p=%2F${US}%2Fjdoe42%2Frepo`],
    ["URL-encoded, lower-case", `?p=%2f${US.toLowerCase()}%2fjdoe42`],
    ["Claude projects dir", `~/.claude/projects/-${US}-jdoe42-ArthAI-repo/`],
    ["lower-case", `/${US.toLowerCase()}/jdoe42`],
    ["dot-prefixed name", `/${US}/.jdoe42`],
    ["home", `cd /${HO}/alexk/work`],
    ["home, dashed", `/-${HO}-alexk-work/`],
  ];
  for (const [label, text] of forms) {
    it(`flags ${label}`, () => {
      const hits = scanText("f.txt", text);
      expect(hits.length, `${label}: ${text}`).toBe(1);
    });
  }

  it("reports the line number, with the name redacted", () => {
    expect(scanText("b.md", `ok\n/${HO}/alexk`)).toEqual([{ file: "b.md", line: 2, text: `/${HO}/a***` }]);
  });

  it("never prints the full name of any form", () => {
    for (const [, text] of forms) {
      expect(JSON.stringify(scanText("f.txt", text))).not.toContain("jdoe42");
      expect(JSON.stringify(scanText("f.txt", text))).not.toContain("alexk");
    }
  });

  it("prints a token-named path as the token number, never the token", () => {
    const tok = "Secret" + "Owner99";
    const hits = scanText("t.ts", `p = "/${US}/${tok.toLowerCase()}/x"`, ["other", tok]);
    expect(hits).toEqual([{ file: "t.ts", line: 1, text: `/${US}/<owner token #2>` }]);
    expect(JSON.stringify(hits).toLowerCase()).not.toContain(tok.toLowerCase());
  });
});

describe("personal path guard — placeholders are allowed", () => {
  const allowed = [
    `/${US}/you/my-project`,
    `/${US}/testuser/.claude`,
    `/${US}/TestUser/x`,
    `/${HO}/user/project`,
    `/${HO}/u/repo`,
    `/${US}/.../arth`,
    `-${US}-testuser-ArthAI-arth`,
    `/mock/${HO}/.claude/plugins`,
    `C:${BS}${US}${BS}you${BS}repo`,
  ];
  for (const text of allowed) {
    it(`allows ${text}`, () => {
      expect(scanText("c.ts", text)).toEqual([]);
    });
  }

  it("redacts to the first character", () => {
    expect(redactHit(`/${US}/jdoe42`, "jdoe42")).toBe(`/${US}/j***`);
  });

  it("treats only listed names as placeholders", () => {
    expect(isFakeName("someone")).toBe(true);
    expect(isFakeName("jdoe42")).toBe(false);
    expect(isFakeName(".claude")).toBe(false);
  });
});

describe("personal path guard — optional owner tokens", () => {
  const tok = "zq" + "owner" + "77";

  it("parses a newline-separated secret and ignores blanks", () => {
    expect(parseDenylist(`${tok}\n\n  other  \r\n`)).toEqual([tok, "other"]);
    expect(parseDenylist(undefined)).toEqual([]);
  });

  it("flags the plain token case-insensitively, by number only", () => {
    const hits = scanTokens("x.ts", `// by ${tok.toUpperCase()}`, ["nothing", tok]);
    expect(hits).toEqual([{ file: "x.ts", line: 1, text: "owner token #2" }]);
    expect(JSON.stringify(hits)).not.toContain(tok);
  });

  it("flags base64 forms at every alignment", () => {
    for (const prefix of ["", "a", "ab"]) {
      const b64 = Buffer.from(`${prefix}user=${tok};`).toString("base64");
      expect(scanTokens("y.txt", b64, [tok]).length, `prefix '${prefix}'`).toBe(1);
    }
  });

  it("skips the exempt files", () => {
    expect(scanTokens("AGENTS.md", tok, [tok])).toEqual([]);
    expect(scanTokens(".claude/knowledge/x.md", tok, [tok])).toEqual([]);
  });
});

describe("personal path guard — image scanner parity", () => {
  const py = readFileSync(join(REPO_ROOT, "scripts/check-image-layers.py"), "utf8");

  it("check-image-layers.py uses the same placeholder names", () => {
    const m = py.match(/FAKE_NAMES = frozenset\(\{([^}]*)\}\)/);
    expect(m, "FAKE_NAMES not found in check-image-layers.py").not.toBeNull();
    const pyNames = new Set([...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
    expect([...pyNames].sort()).toEqual([...FAKE_NAMES].sort());
  });

  it("check-image-layers.py uses the identical path pattern", () => {
    const m = py.match(/^PERSONAL_PATH_PATTERN = r"(.*)"$/m);
    expect(m, "PERSONAL_PATH_PATTERN not found in check-image-layers.py").not.toBeNull();
    expect(m![1]).toBe(PERSONAL_PATH_PATTERN);
  });
});
