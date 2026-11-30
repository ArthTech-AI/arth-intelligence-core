#!/usr/bin/env python3
"""Independent oracle for the Run Explorer read model (stdlib only, shares no code).

Usage:
  python3 -I reference-turns.py --extract <transcript.jsonl>
      canonical JSON of extractTurns() output.
  python3 -I reference-turns.py --timeline <main.jsonl> [<subagent.jsonl> ...]
      canonical JSON of the pricing-relevant part of `arth timeline --json`:
      turns (tokens, provider, cost, costSplit, cacheHitPct, ...), models, total,
      totalPartial, unregisteredModels and the audit counters.

Everything is re-implemented here from the written rules; the rate table below
is transcribed BY HAND from .claude/plans/run-explorer-rates-source.md (and the
Fireworks / local sources it cites), NOT generated from model-rates.ts.
Output: sorted keys, no whitespace, non-ASCII verbatim.
"""
import json
import math
import re
import sys

PREFIX = "\U0001F500 Routing:"
ASSISTANT_LOOKING = re.compile(r'"type"\s*:\s*"assistant"')

# ---------------------------------------------------------------------------
# Hand-transcribed rate table. USD per MTok:
#   (input, cache_write_5m, cache_write_1h, cache_read, output)
# ---------------------------------------------------------------------------
ANTHROPIC = {
    "claude-fable-5-2": (8, 10, 16, 0.20, 40),
    "claude-mythos-5-2": (8, 10, 16, 0.20, 40),
    "claude-fable-5-1": (10, 12.50, 20, 0.25, 50),
    "claude-mythos-5-1": (10, 12.50, 20, 0.25, 50),
    "claude-fable-5": (10, 12.50, 20, 1, 50),
    "claude-mythos-5": (10, 12.50, 20, 1, 50),
    "claude-opus-5-5": (4, 5, 8, 0.20, 20),
    "claude-opus-5": (5, 6.25, 10, 0.50, 25),
    "claude-opus-4-8": (5, 6.25, 10, 0.50, 25),
    "claude-opus-4-7": (5, 6.25, 10, 0.50, 25),
    "claude-opus-4-6": (5, 6.25, 10, 0.50, 25),
    "claude-opus-4-5": (5, 6.25, 10, 0.50, 25),
    "claude-sonnet-5-5": (2, 2.50, 4, 0.10, 10),
    "claude-sonnet-5": (2, 2.50, 4, 0.20, 10),
    "claude-sonnet-4-6": (3, 3.75, 6, 0.30, 15),
    "claude-sonnet-4-5": (3, 3.75, 6, 0.30, 15),
    "claude-haiku-4-5": (1, 1.25, 2, 0.10, 5),
}
# Haiku 5.5: per-request tier on prompt = input + cache read + cache creation.
HAIKU55_LOW = (0.10, 0.125, 0.20, 0.01, 0.50)
HAIKU55_HIGH = (0.50, 0.625, 1, 0.05, 2.50)
# Published fast mode (speed "fast"): input/output from the pricing page; cache
# multipliers on top (page: opus-5-5 8/40 on 4/20 standard, i.e. 2x everywhere).
FAST = {
    "claude-opus-5-5": (8, 10, 16, 0.4, 40),
    "claude-fable-5-2": (16, 20, 32, 0.4, 80),
    "claude-mythos-5-2": (16, 20, 32, 0.4, 80),
    "claude-opus-5": (10, 12.5, 20, 1, 50),
    "claude-opus-4-8": (10, 12.5, 20, 1, 50),
}
# Fireworks Standard serverless: (input, output, cached input); no cache-write price.
FIREWORKS = {
    "accounts/fireworks/models/kimi-k2p7-code": (0.95, 4.0, 0.19),
    "accounts/fireworks/models/glm-5p2": (1.4, 4.4, 0.14),
    "accounts/fireworks/models/qwen3p7-plus": (0.4, 1.6, 0.08),
    "accounts/fireworks/models/deepseek-v4-pro-0813": (1.74, 3.48, 0.145),
}
LOCAL = {
    "qwen2.5-coder-7b-instruct",
    "qwen3-coder-30b-a3b",
    "qwen2.5-coder:7b",
    "qwen3-coder:30b-a3b",
    "qwen3.8-27b",
    "inkling-2-mini",
    "gemma-4-31b-it-qat",
}

LP = "list_price_estimate_not_billed"
EST = "estimate"


def is_count(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def routing_of_record(content):
    """(has_text, line): last text block, last prefixed line, only if it ends the response
    (nothing after it, or exactly one indented 'Why:' line)."""
    if not isinstance(content, list):
        return (False, None)
    last = None
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
            last = block["text"]
    if last is None:
        return (False, None)
    lines = [l[:-1] if l.endswith("\r") else l for l in last.split("\n")]
    while lines and lines[-1].strip() == "":
        lines.pop()
    idx = -1
    for i, l in enumerate(lines):
        if l.startswith(PREFIX):
            idx = i
    if idx < 0:
        return (True, None)
    after = lines[idx + 1:]
    ok = len(after) == 0 or (len(after) == 1 and re.match(r"^\s+Why:", after[0]) is not None)
    return (True, lines[idx] if ok else None)


def extract(text):
    recs = []
    for idx, raw in enumerate(text.split("\n")):
        body = raw[:-1] if raw.endswith("\r") else raw
        if body.strip() == "":
            continue
        try:
            recs.append((idx + 1, True, json.loads(body), body))
        except ValueError:
            recs.append((idx + 1, False, None, body))
    turns = {}
    order = []
    disagree = set()
    unrec = []
    synthetic = 0
    api_err = 0
    uuids = []
    parents = []
    for n, ok, d, body in recs:
        if not ok:
            unrec.append({"assistant": ASSISTANT_LOOKING.search(body) is not None, "line": n, "reason": "invalid_json"})
            continue
        if not isinstance(d, dict):
            dumped = json.dumps(d, ensure_ascii=False, separators=(",", ":"))
            unrec.append({"assistant": ASSISTANT_LOOKING.search(dumped) is not None, "line": n, "reason": "not_an_object"})
            continue
        if isinstance(d.get("uuid"), str):
            uuids.append(d["uuid"])
        if isinstance(d.get("parentUuid"), str):
            parents.append(d["parentUuid"])
        if d.get("type") != "assistant":
            continue
        flagged = d.get("isApiErrorMessage") is True
        if flagged:
            api_err += 1

        def bad(reason):
            unrec.append({"assistant": True, "line": n, "reason": reason})

        msg = d.get("message")
        if not isinstance(msg, dict):
            bad("missing_message"); continue
        mid = msg.get("id")
        if not isinstance(mid, str) or mid == "":
            bad("missing_message_id"); continue
        model = msg.get("model")
        if not isinstance(model, str) or model == "":
            bad("missing_model"); continue
        if model == "<synthetic>":
            synthetic += 1
            if not flagged:
                api_err += 1
            continue
        u = msg.get("usage")
        if not isinstance(u, dict):
            bad("missing_usage"); continue
        i_t, o_t = u.get("input_tokens"), u.get("output_tokens")
        has_cr, has_cc = "cache_read_input_tokens" in u, "cache_creation_input_tokens" in u
        cr_t, cc_t = u.get("cache_read_input_tokens"), u.get("cache_creation_input_tokens")
        if not (is_count(i_t) and is_count(o_t) and (not has_cr or is_count(cr_t)) and (not has_cc or is_count(cc_t))):
            bad("invalid_usage"); continue
        ts = d.get("timestamp")
        if not isinstance(ts, str) or ts == "":
            bad("missing_timestamp"); continue
        w5 = w1 = None
        cc = u.get("cache_creation")
        if isinstance(cc, dict) and is_count(cc.get("ephemeral_5m_input_tokens")) and is_count(cc.get("ephemeral_1h_input_tokens")):
            w5 = cc["ephemeral_5m_input_tokens"]
            w1 = cc["ephemeral_1h_input_tokens"]
        has_text, rl = routing_of_record(msg.get("content"))
        prev = turns.get(mid)
        t = {
            "messageId": mid,
            "requestId": d["requestId"] if isinstance(d.get("requestId"), str) else None,
            "tsFirst": prev["tsFirst"] if prev else ts,
            "tsLast": ts,
            "model": model,
            "isSidechain": d.get("isSidechain") is True,
            "input": i_t,
            "cacheRead": cr_t if has_cr else 0,
            "cacheCreation": cc_t if has_cc else 0,
            "cacheWrite5m": w5,
            "cacheWrite1h": w1,
            "output": o_t,
            "cacheCreationMissing": not has_cc,
            "cacheReadMissing": not has_cr,
            "speed": u["speed"] if isinstance(u.get("speed"), str) else None,
            "routingLine": rl if has_text else (prev["routingLine"] if prev else None),
            "usageDisagree": prev["usageDisagree"] if prev else False,
        }
        sig = lambda x: (x["input"], x["cacheRead"], x["cacheCreation"], x["cacheWrite5m"], x["cacheWrite1h"], x["output"])
        if prev is None:
            order.append(mid)
        elif sig(prev) != sig(t):
            disagree.add(mid)
            t["usageDisagree"] = True
        turns[mid] = t
    uuid_set = set(uuids)
    return {
        "apiErrorLines": api_err,
        "chainBreaks": sum(1 for p in parents if p not in uuid_set),
        "parents": parents,
        "syntheticSkipped": synthetic,
        "turns": [turns[m] for m in order],
        "unrecognized": unrec,
        "usageDisagreements": len(disagree),
        "uuids": uuids,
    }


# ---------------------------------------------------------------------------
# Pricing
# ---------------------------------------------------------------------------
def usd(v, label):
    return {"kind": "usd", "usd": v, "label": label}


def na(reason):
    return {"kind": "na", "reason": reason}


UNKNOWN = {"kind": "unknown", "reason": "unregistered_model"}
LOCAL0 = {"kind": "local0"}


def price(t):
    """-> (provider, cost, split) for one extracted turn."""
    model = t["model"]
    split_keys = ("uncached", "cacheRead", "cacheWrite", "output")
    if model in LOCAL:
        return "local", LOCAL0, {k: LOCAL0 for k in split_keys}
    if model in FIREWORKS:
        inp, out, cached = FIREWORKS[model]
        provider, base_label = "fireworks", EST
        rates = (inp, None, None, cached, out)
    elif model in ANTHROPIC or model == "claude-haiku-5-5":
        provider, base_label = "anthropic", LP
        if t["speed"] == "fast":
            if model not in FAST:
                x = na("fast_rate_unpublished")
                return "anthropic", x, {k: x for k in split_keys}
            rates = FAST[model]
        elif model == "claude-haiku-5-5":
            prompt = t["input"] + t["cacheRead"] + t["cacheCreation"]
            rates = HAIKU55_HIGH if prompt > 100000 else HAIKU55_LOW
        else:
            rates = ANTHROPIC[model]
    else:
        return "unknown", UNKNOWN, {k: UNKNOWN for k in split_keys}

    if provider == "anthropic":
        r_in, r_w5, r_w1, r_rd, r_out = rates
    else:
        r_in, r_w5, r_w1, r_rd, r_out = rates
    M = 1000000
    split = {}
    split["uncached"] = usd(t["input"] * r_in / M, base_label)
    split["cacheRead"] = na("cache_read_missing") if t["cacheReadMissing"] else usd(t["cacheRead"] * r_rd / M, base_label)

    # cache write, in precedence order
    cc = t["cacheCreation"]
    w5, w1 = t["cacheWrite5m"], t["cacheWrite1h"]
    split_present = w5 is not None and w1 is not None
    if t["cacheCreationMissing"]:
        cw = na("cache_creation_missing")
    elif split_present and w5 + w1 != cc:
        cw = na("inconsistent_cache_split")
    elif cc == 0:
        cw = usd(0.0, base_label)
    elif r_w5 is None or r_w1 is None:
        cw = na("cache_write_rate_unpublished")
    elif split_present:
        cw = usd((w5 * r_w5 + w1 * r_w1) / M, base_label)
    else:
        cw = usd(cc * r_w5 / M, EST)  # unsplit: priced at the 5m rate, labelled estimate
    split["cacheWrite"] = cw
    split["output"] = usd(t["output"] * r_out / M, base_label)

    total = 0.0
    label = base_label
    result = None
    for k in split_keys:
        p = split[k]
        if p["kind"] == "usd":
            total += p["usd"]
            if p["label"] == EST:
                label = EST
        else:
            result = p
            break
    cost = result if result is not None else usd(total, label)
    return provider, cost, split


def sum_costs(values):
    """Session / per-model total: usd only; returns (cost, partial)."""
    total = 0.0
    saw_usd = False
    label = LP
    saw_local = False
    missing = None
    partial = False
    for v in values:
        if v["kind"] == "usd":
            total += v["usd"]
            if saw_usd and v["label"] != label:
                label = EST
            elif not saw_usd:
                label = v["label"]
            saw_usd = True
        elif v["kind"] == "local0":
            saw_local = True
        else:
            partial = True
            if missing is None:
                missing = v
    if saw_usd:
        return usd(total, label), partial
    if saw_local and missing is None:
        return LOCAL0, False
    if missing is not None:
        return missing, True
    return na("no_turns"), False


def timeline(paths):
    results = []
    for p in paths:
        with open(p, "r", encoding="utf-8", newline="") as fh:
            results.append(extract(fh.read()))
    seen = set()
    extracted = []
    for r in results:
        for t in r["turns"]:
            if t["messageId"] in seen:
                continue
            seen.add(t["messageId"])
            extracted.append(t)
    # stable sort by first timestamp (ISO-8601 'Z' strings; invalid -> keep order)
    def ms(t):
        s = t["tsFirst"]
        m = re.match(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$", s)
        if not m:
            return None
        import calendar
        y, mo, d, h, mi, se = (int(m.group(i)) for i in range(1, 7))
        frac = int((m.group(7) or "0").ljust(3, "0")[:3])
        return calendar.timegm((y, mo, d, h, mi, se)) * 1000 + frac
    # JS comparator returns 0 when either is NaN; emulate with an insertion-stable sort
    import functools
    def cmp(a, b):
        x, y = ms(a), ms(b)
        if x is None or y is None:
            return 0
        return -1 if x < y else (1 if x > y else 0)
    extracted = sorted(extracted, key=functools.cmp_to_key(cmp))

    rows = []
    anomalies = 0
    for i, t in enumerate(extracted):
        provider, cost, split = price(t)
        denom = t["input"] + t["cacheRead"] + t["cacheCreation"]
        # a missing cache field is "not recorded" (null), never 0, and makes the hit rate null too
        hit = None if (denom == 0 or t["cacheReadMissing"] or t["cacheCreationMissing"]) else math.floor(t["cacheRead"] / denom * 1000 + 0.5) / 10
        rows.append({
            "index": i + 1,
            "messageId": t["messageId"],
            "model": t["model"],
            "isSidechain": t["isSidechain"],
            "provider": provider,
            "tokens": {
                "input": t["input"],
                "cacheRead": None if t["cacheReadMissing"] else t["cacheRead"],
                "cacheCreation": None if t["cacheCreationMissing"] else t["cacheCreation"],
                "cacheWrite5m": t["cacheWrite5m"], "cacheWrite1h": t["cacheWrite1h"], "output": t["output"],
            },
            "cacheHitPct": hit,
            "cost": cost,
            "costSplit": split,
            "traceLine": t["routingLine"],
        })
        w5, w1 = t["cacheWrite5m"], t["cacheWrite1h"]
        if t["cacheCreationMissing"] or t["cacheReadMissing"] or (w5 is not None and w1 is not None and w5 + w1 != t["cacheCreation"]):
            anomalies += 1

    total, partial = sum_costs([r["cost"] for r in rows])
    unrec_assistant = sum(1 for r in results for u in r["unrecognized"] if u["assistant"])
    partial = partial or unrec_assistant > 0
    by_model = {}
    order = []
    for r in rows:
        if r["model"] not in by_model:
            by_model[r["model"]] = {"provider": r["provider"], "costs": []}
            order.append(r["model"])
        by_model[r["model"]]["costs"].append(r["cost"])
    models = [
        {"model": m, "provider": by_model[m]["provider"], "turns": len(by_model[m]["costs"]), "cost": sum_costs(by_model[m]["costs"])[0]}
        for m in order
    ]
    models.sort(key=lambda x: (-x["turns"], x["model"]))
    unregistered = sorted(m["model"] for m in models if m["provider"] == "unknown")

    all_uuids = set()
    for r in results:
        all_uuids.update(r["uuids"])
    chain = sum(1 for r in results for p in r["parents"] if p not in all_uuids)
    audit = {
        "apiErrorLines": sum(r["apiErrorLines"] for r in results),
        "cacheAnomalies": anomalies,
        "missingTurns": unrec_assistant + chain,
        "unrecognizedLines": sum(len(r["unrecognized"]) for r in results),
        "usageDisagreements": sum(r["usageDisagreements"] for r in results),
    }
    return {
        "audit": audit,
        "models": models,
        "total": total,
        "totalPartial": partial,
        "turns": rows,
        "unregisteredModels": unregistered,
    }


def main(argv):
    mode = argv[1]
    if mode == "--extract":
        with open(argv[2], "r", encoding="utf-8", newline="") as fh:
            out = extract(fh.read())
    elif mode == "--timeline":
        out = timeline(argv[2:])
    else:
        sys.exit("usage: reference-turns.py --extract <file> | --timeline <file>...")
    sys.stdout.write(json.dumps(out, sort_keys=True, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main(sys.argv)
