#!/usr/bin/env python3
"""Fail if any LAYER of an image ships our source (maps or inlined sources).

Checking the running container's filesystem (`find / -name '*.map'`) is not
enough: a file deleted in a later layer is only whited out, and stays readable
in the earlier layer that added it. Found 2026-11-29 on arthai/intelligence
:latest: 17 maps with sourcesContent (including runs/cloud/**) in the
COPY --from=builder layers, hidden by a later `find -delete`.

This is the independent gate, so it does not trust today's layout:
  * any *.map anywhere outside THIRD-PARTY node_modules (our own @arth/*
    packages count as ours wherever they sit, e.g. under .pnpm/);
  * regular files AND hard links (a hard-linked map hides its content under
    another name);
  * our .js/.mjs/.cjs files (any outside third-party node_modules and known
    tool caches; oversized or unreadable ones are findings) carrying an inline `sourceMappingURL=data:` or a
    `"sourcesContent"` payload;
  * the dashboard's build-only `.next/cache`;
  * a real person's home-directory path (`/Users/<name>`, `/home/<name>`) in
    any text file a non-base layer adds (layers of the --base image are
    skipped, so our files are scanned wherever they land), in the forms listed
    in scripts/check-personal-paths.ts (placeholder names in FAKE_NAMES are
    allowed), plus the optional owner tokens from the PERSONAL_DENYLIST
    secret; hits are printed redacted;
  * fails closed (rc 2) if the image can't be read, a layer can't be opened,
    or the engine entry point isn't found in any layer (layout changed).

Usage: check-image-layers.py <image-ref> [--base <base-image-ref>] [--skip-entry-check]
         [--forbid-path GLOB]... [--forbid-bytes-hex HEX]... [--require-bytes-hex HEX]...
         [--patterns-file FILE]...
  Edition rules (ee-seams §1.7), all optional; with none, behaviour is unchanged:
  --forbid-path       fnmatch on every member path of EVERY layer (a later whiteout
                      does not hide it), e.g. 'app/ee/*' for the core image;
  --forbid-bytes-hex  bytes that must not appear in any .js/.mjs/.cjs/.json/.map/
                      .html/.rsc file of any layer, third-party node_modules included;
  --require-bytes-hex bytes that must appear in at least one such file (positive check);
  --patterns-file     lines `forbid-path <glob>` | `forbid-bytes-hex <hex>` |
                      `require-bytes-hex <hex>`; `#` comments and blank lines ignored.
  Findings print `<rule>: <layer>:<path>`; a hex value is never echoed decoded.
  The image (and --base, when given) must be loaded locally. With --base the
  base image's layers are skipped by the personal-path scan; without it every
  layer is scanned. --skip-entry-check is for synthetic self-test images.
Not flagged: /var/home/<name> (Fedora Silverblue) — /home must not follow a
path word, so /var/home is treated like /mock/home.
Exit 0 = clean, 1 = our source found, 2 = could not inspect.
"""
import fnmatch
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile

ENTRY = "packages/engine/dist/server-main.js"
SCRIPT_EXT = (".js", ".mjs", ".cjs")
INLINE_MARKERS = (b"sourceMappingURL=data:", b'"sourcesContent"')
MAX_SCAN_BYTES = 64 * 1024 * 1024  # our bundles are far smaller; skip giants

# Placeholder user names allowed in example paths (compared lower-case). Keep in
# sync with FAKE_NAMES in scripts/check-personal-paths.ts (personal-paths.test.ts
# checks parity, and that PERSONAL_PATH_PATTERN is identical).
FAKE_NAMES = frozenset({
    "you", "me", "foo", "bar", "someone", "test", "testuser", "user", "u",
    "dev", "example", "runner", "node", "...",
})
PERSONAL_PATH_PATTERN = r"(?:\\\\|\\/|\\|/|%2F)Users(?:\\\\|\\/|\\|/|%2F)([A-Za-z0-9._-]+)|(?<![A-Za-z0-9_.-])(?:\\\\|\\/|\\|/|%2F)home(?:\\\\|\\/|\\|/|%2F)([A-Za-z0-9._-]+)|(?<![A-Za-z0-9_.])-(?:Users|home)-([A-Za-z0-9._]+)"
PERSONAL_PATH_RE = re.compile(PERSONAL_PATH_PATTERN.encode(), re.IGNORECASE)

# Personal-path scope is decided by LAYER, not by path: every layer the base
# image (FROM node:<tag>) brought is skipped, and every file our own stages
# add is scanned wherever it lands (/app, /opt, /usr, /etc, /var, /root/...).
# The only path exclusions are exact third-party stores: node_modules
# (is_ours), pnpm's content-addressable store (only downloaded package
# contents, ~800 MB; scanning it takes minutes) and corepack's downloaded
# package-manager releases (pnpm's own README has user-home URLs). Anything
# else under /root/.local/share/pnpm or /root/.cache is still scanned.
THIRD_PARTY_STORES = ("root/.local/share/pnpm/store/", "root/.cache/node/corepack/v1/")


def in_third_party_store(path: str) -> bool:
    return path.startswith(THIRD_PARTY_STORES)


def redact(match: str, name: str) -> str:
    """Never print a name in full: an owner token becomes its number, any
    other name keeps only its first character. Logs of a public repo are public."""
    prefix = match[: len(match) - len(name)]
    for k, tok in enumerate(TOKENS):
        if tok.lower() == name.lower():
            return f"{prefix}<owner token #{k + 1}>"
    return f"{prefix}{name[:1]}***"


def personal_paths(data: bytes) -> list:
    """Real-looking home-directory paths in data (placeholder names skipped), redacted."""
    out = []
    for m in PERSONAL_PATH_RE.finditer(data):
        raw = next((g for g in m.groups() if g is not None), b"")
        name = raw.decode("ascii", "replace")
        if name.lower() not in FAKE_NAMES:
            out.append(redact(m.group(0).decode("ascii", "replace"), name))
    return out


def token_needles(token: str) -> list:
    """Plain token (lower-cased) plus its base64 forms at the three alignments."""
    import base64
    t = token.strip()
    if not t:
        return []
    needles = [t.lower().encode()]
    for pad in range(3):
        b64 = base64.b64encode(b"\0" * pad + t.encode()).decode().rstrip("=")
        start = 0 if pad == 0 else -(-(pad * 4) // 3) + 1
        core = b64[start:-2]
        if len(core) >= 6:
            needles.append(core.encode())
    return needles


# Optional owner tokens from the PERSONAL_DENYLIST secret (newline-separated).
# Absent (forks, local runs) => skipped. Hits are reported by number only.
TOKENS = [s.strip() for s in os.environ.get("PERSONAL_DENYLIST", "").splitlines() if s.strip()]
TOKEN_NEEDLES = [token_needles(tok) for tok in TOKENS]


def token_hits(data: bytes) -> list:
    lower = data.lower()
    out = []
    for k, needles in enumerate(TOKEN_NEEDLES):
        if any((n in lower) if j == 0 else (n in data) for j, n in enumerate(needles)):
            out.append(f"owner token #{k + 1}")
    return out


BYTES_EXT = (".js", ".mjs", ".cjs", ".json", ".map", ".html", ".rsc")
RULE_KINDS = ("forbid-path", "forbid-bytes-hex", "require-bytes-hex")


def parse_patterns_file(path: str, rules: dict) -> None:
    """Append the rules in `path` to `rules`; ValueError on a bad line."""
    with open(path, encoding="utf-8") as fh:
        for n, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            kind, _, value = line.partition(" ")
            value = value.strip()
            if kind not in RULE_KINDS or not value:
                raise ValueError(f"{path}:{n}: expected `<rule> <value>`, rule one of {', '.join(RULE_KINDS)}")
            add_rule(rules, kind, value)


def add_rule(rules: dict, kind: str, value: str) -> None:
    if kind == "forbid-path":
        rules["forbid-path"].append(value)
        return
    try:
        needle = bytes.fromhex(value)
    except ValueError:
        raise ValueError(f"{kind}: not valid hex") from None
    if not needle:
        raise ValueError(f"{kind}: empty")
    rules[kind].append((value.lower(), needle))


def norm(name: str) -> str:
    return name[2:] if name.startswith("./") else name.lstrip("/")


def is_ours(path: str) -> bool:
    """Outside third-party node_modules, or inside it but one of our packages."""
    if "/node_modules/" not in "/" + path:
        return True
    return "/@arth/" in path or ".pnpm/@arth+" in path


# Tool caches that legitimately contain the string "sourcesContent" (e.g.
# corepack's bundled pnpm.cjs) and are not ours. A deny-list, so any other JS
# outside third-party node_modules is scanned (review of #271).
TOOL_CACHE_DIRS = ("/.cache/node/corepack/", "/.npm/_cacache/")


def is_our_code(path: str) -> bool:
    p = "/" + path
    return not any(d in p for d in TOOL_CACHE_DIRS)


def base_diff_ids(base_ref: str) -> list:
    out = subprocess.run(["docker", "image", "inspect", "--format", "{{json .RootFS.Layers}}", base_ref],
                         check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def main() -> int:
    args = sys.argv[1:]
    base_ref, skip_entry = None, False
    if "--skip-entry-check" in args:  # synthetic self-test images only
        args.remove("--skip-entry-check")
        skip_entry = True
    if "--base" in args:
        k = args.index("--base")
        if k + 1 >= len(args):
            print(__doc__, file=sys.stderr)
            return 2
        base_ref = args[k + 1]
        del args[k:k + 2]
    rules = {"forbid-path": [], "forbid-bytes-hex": [], "require-bytes-hex": []}
    rest = []
    k = 0
    try:
        while k < len(args):
            a = args[k]
            flag = a[2:] if a.startswith("--") else None
            if flag in RULE_KINDS or flag == "patterns-file":
                if k + 1 >= len(args):
                    raise ValueError(f"{a} needs a value")
                if flag == "patterns-file":
                    parse_patterns_file(args[k + 1], rules)
                else:
                    add_rule(rules, flag, args[k + 1])
                k += 2
                continue
            rest.append(a)
            k += 1
    except (OSError, ValueError) as exc:
        print(f"check-image-layers: bad arguments: {exc}", file=sys.stderr)
        return 2
    args = rest
    if len(args) != 1:
        print(__doc__, file=sys.stderr)
        return 2
    ref = args[0]
    required_seen = set()
    found, entry_seen = [], False
    with tempfile.TemporaryDirectory(prefix="layerscan-") as tmp:
        img = os.path.join(tmp, "image.tar")
        try:
            subprocess.run(["docker", "save", "-o", img, ref], check=True, capture_output=True)
            outer = tarfile.open(img, mode="r:")
            manifest = json.load(outer.extractfile("manifest.json"))[0]
            layers = manifest["Layers"]
            diff_ids = json.load(outer.extractfile(manifest["Config"]))["rootfs"]["diff_ids"]
        except Exception as exc:  # fail closed: an unreadable image is not a clean one
            print(f"check-image-layers: cannot inspect {ref}: {type(exc).__name__}: {exc}", file=sys.stderr)
            return 2
        n_base = 0
        if base_ref:
            try:
                base_ids = base_diff_ids(base_ref)
            except Exception as exc:
                print(f"check-image-layers: cannot inspect base {base_ref}: {type(exc).__name__}: {exc}", file=sys.stderr)
                return 2
            if diff_ids[: len(base_ids)] != base_ids:
                print(f"check-image-layers: {ref} is not built on the local {base_ref} "
                      "(base layers differ); pull the exact base and retry", file=sys.stderr)
                return 2
            n_base = len(base_ids)
        print(f"personal-path scope: layers {n_base}..{len(layers) - 1} "
              f"({'base ' + base_ref + ' skipped' if base_ref else 'no --base: all layers'})")

        for i, layer in enumerate(layers):
            try:
                inner = tarfile.open(fileobj=outer.extractfile(layer), mode="r:*")
                members = inner.getmembers()
            except Exception as exc:
                print(f"check-image-layers: layer {i} unreadable ({type(exc).__name__})", file=sys.stderr)
                return 2
            for m in members:
                path = norm(m.name)
                base = path.rsplit("/", 1)[-1]
                if base.startswith(".wh."):
                    continue  # whiteout markers carry no content
                if path.endswith(ENTRY):
                    entry_seen = True
                for glob in rules["forbid-path"]:
                    if fnmatch.fnmatchcase(path, glob):
                        found.append((i, path, f"forbid-path {glob}"))
                if (rules["forbid-bytes-hex"] or rules["require-bytes-hex"]) and path.endswith(BYTES_EXT) \
                        and (m.isreg() or m.islnk()):
                    if m.isreg() and m.size > MAX_SCAN_BYTES:
                        found.append((i, path, f"too large to scan ({m.size} bytes); refusing to assume clean"))
                    else:
                        try:
                            bf = inner.extractfile(m)
                        except Exception:
                            bf = None
                        if bf is None:
                            found.append((i, path, "content unreadable; refusing to assume clean"))
                        else:
                            bdata = bf.read(MAX_SCAN_BYTES + 1)
                            for hexv, needle in rules["forbid-bytes-hex"]:
                                if needle in bdata:
                                    found.append((i, path, f"forbid-bytes {hexv[:16]}{'...' if len(hexv) > 16 else ''}"))
                            for hexv, needle in rules["require-bytes-hex"]:
                                if hexv not in required_seen and needle in bdata:
                                    required_seen.add(hexv)
                if not is_ours(path):
                    continue
                if "/.next/cache/" in path + "/" or path.endswith("/.next/cache"):
                    found.append((i, path, ".next/cache (build-only)"))
                    continue
                if not (m.isreg() or m.islnk()):
                    continue
                if path.endswith(".map"):
                    found.append((i, path, "source map"))
                    continue
                if i >= n_base and not in_third_party_store(path):
                    # Personal-path / owner-token scan over every text file our
                    # own layers add, wherever it lands.
                    if m.isreg() and m.size > MAX_SCAN_BYTES:
                        found.append((i, path, f"too large to scan ({m.size} bytes); refusing to assume clean"))
                        continue
                    try:
                        pf = inner.extractfile(m)
                    except Exception:
                        pf = None
                    if pf is None:
                        found.append((i, path, "content unreadable; refusing to assume clean"))
                        continue
                    pdata = pf.read(MAX_SCAN_BYTES + 1)
                    if b"\0" not in pdata[:8192]:
                        hits = personal_paths(pdata) + token_hits(pdata)
                        if hits:
                            found.append((i, path, "personal path/token " + ", ".join(sorted(set(hits))[:3])))
                            continue
                if path.endswith(SCRIPT_EXT) and (m.isreg() or m.islnk()) and is_our_code(path):
                    if m.isreg() and m.size > MAX_SCAN_BYTES:
                        found.append((i, path, f"too large to scan ({m.size} bytes); refusing to assume clean"))
                        continue
                    try:
                        f = inner.extractfile(m)  # follows hard links to their content
                    except Exception:
                        f = None
                    if f is None:
                        found.append((i, path, "content unreadable; refusing to assume clean"))
                        continue
                    data = f.read(MAX_SCAN_BYTES + 1)
                    if len(data) > MAX_SCAN_BYTES:
                        found.append((i, path, "too large to scan; refusing to assume clean"))
                        continue
                    for marker in INLINE_MARKERS:
                        if marker in data:
                            found.append((i, path, "inline " + marker.decode()))
                            break

    if not entry_seen and not skip_entry:
        print(f"check-image-layers: {ENTRY} not found in any layer of {ref}; "
              "layout changed, refusing to call it clean", file=sys.stderr)
        return 2
    for hexv, _ in rules["require-bytes-hex"]:
        if hexv not in required_seen:
            found.append(("-", "(no file)", f"require-bytes {hexv[:16]}{'...' if len(hexv) > 16 else ''} not found in any layer"))
    n_rules = sum(len(v) for v in rules.values())
    if n_rules:
        print(f"edition rules: {len(rules['forbid-path'])} forbid-path, {len(rules['forbid-bytes-hex'])} forbid-bytes, "
              f"{len(rules['require-bytes-hex'])} require-bytes")
    print("owner-token check: " + (f"ON ({len(TOKENS)} token(s))" if TOKENS else "SKIPPED (PERSONAL_DENYLIST not set)"))
    if found:
        print(f"FAIL: {len(found)} item(s) of our source in image layers of {ref}:")
        for i, path, why in found[:50]:
            print(f"  layer {i}: {path}  [{why}]")
        return 1
    extra = ", and every edition rule holds" if n_rules else ""
    print(f"OK: no source maps, inline sources, .next/cache or personal paths in any of the {len(layers)} layers of {ref}{extra}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
