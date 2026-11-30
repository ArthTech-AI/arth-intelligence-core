#!/usr/bin/env node
/**
 * check-open-cli-bundle.mjs — the open CLI bundle (arth.mjs) carries no team
 * (ee) or AWS code (ee-seams Phase 2c, A2.5; owner decision 2026-11-30).
 *
 *   node scripts/check-open-cli-bundle.mjs <open-bundle> [--team <team-bundle>]
 *
 * Every `forbid-bytes-hex` rule in scripts/core-forbidden.patterns is searched
 * in the open bundle; any hit fails. With --team, the team bundle must contain
 * the team-only command (`runCloudSetup`), proving the check can see what it
 * forbids (positive control). Findings print `forbid-bytes: <file>:<line>` with
 * the rule's comment, never the decoded hex.
 * Exit 0 clean | 1 finding | 2 cannot read / bad args (fail closed).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PATTERNS = path.join(path.dirname(fileURLToPath(import.meta.url)), "core-forbidden.patterns");

export function loadForbiddenBytes(file = PATTERNS) {
  const rules = [];
  let comment = "";
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#")) {
      comment = line.replace(/^#\s*/, "");
      continue;
    }
    const m = /^forbid-bytes-hex\s+([0-9a-f]+)$/i.exec(line);
    if (m) {
      if (m[1].length % 2) throw new Error(`bad hex in ${file}: ${line}`);
      rules.push({ needle: Buffer.from(m[1], "hex"), what: comment || "(unnamed rule)" });
    }
    comment = line === "" ? "" : comment;
  }
  if (rules.length === 0) throw new Error(`no forbid-bytes-hex rules in ${file}`);
  return rules;
}

export function findHits(data, rules) {
  const hits = [];
  for (const { needle, what } of rules) {
    const i = data.indexOf(needle);
    if (i !== -1) hits.push({ what, line: data.subarray(0, i).toString("utf8").split("\n").length });
  }
  return hits;
}

function main(argv) {
  const args = [...argv];
  let team = null;
  const t = args.indexOf("--team");
  if (t !== -1) {
    team = args[t + 1];
    if (!team) return usage();
    args.splice(t, 2);
  }
  if (args.length !== 1) return usage();
  let rules, open;
  try {
    rules = loadForbiddenBytes();
    open = readFileSync(args[0]);
  } catch (e) {
    console.error(`check-open-cli-bundle: cannot read: ${e.message}`);
    return 2;
  }
  if (team) {
    let teamData;
    try {
      teamData = readFileSync(team);
    } catch (e) {
      console.error(`check-open-cli-bundle: cannot read team bundle: ${e.message}`);
      return 2;
    }
    if (!teamData.includes(Buffer.from("runCloudSetup"))) {
      console.error(`check-open-cli-bundle: positive control failed: ${team} has no team command`);
      return 1;
    }
  }
  const hits = findHits(open, rules);
  for (const h of hits) console.error(`forbid-bytes: ${args[0]}:${h.line}  [${h.what}]`);
  if (hits.length) {
    console.error(`FAIL: ${hits.length} team/AWS rule(s) matched in the open CLI bundle`);
    return 1;
  }
  console.log(`OK: ${args[0]} matches none of ${rules.length} team/AWS rules${team ? " (positive control passed)" : ""}`);
  return 0;
}

function usage() {
  console.error("usage: check-open-cli-bundle.mjs <open-bundle> [--team <team-bundle>]");
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
