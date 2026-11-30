#!/bin/sh
# arth-install-agent-sdk — install the Claude Agent SDK into the agent-SDK volume.
#
# The core image does not include @anthropic-ai/claude-agent-sdk (Arth never
# redistributes it). Local runs (Missions) need it. Run ONCE, on the host:
#
#     docker exec arthai-intelligence arth-install-agent-sdk
#
# It downloads Anthropic's package from the public npm registry into
# $ARTH_AGENT_SDK_DIR (a volume, so it survives image updates). The engine picks
# it up on the next run start; no restart needed.
#
# Supply chain (red team ATTACK-3): the WHOLE dependency tree is pinned by the
# lockfile shipped in the image (/opt/arth/agent-sdk-lock: exact versions,
# sha512 integrity, registry.npmjs.org URLs only) and installed with `npm ci`.
# Install scripts never run (--ignore-scripts; the tree has none). No user,
# global, project or environment npm configuration is read (clean env, empty
# --userconfig/--globalconfig files, and a .npmrc in the volume is refused).
# The version is fixed by that lockfile, not by any environment variable.
set -eu

DIR="${ARTH_AGENT_SDK_DIR:?ARTH_AGENT_SDK_DIR is not set}"
LOCK_DIR=/opt/arth/agent-sdk-lock
REGISTRY=https://registry.npmjs.org/

if [ ! -f "$LOCK_DIR/package.json" ] || [ ! -f "$LOCK_DIR/package-lock.json" ]; then
  echo "error: $LOCK_DIR is incomplete; this image cannot install the Claude Agent SDK." >&2
  exit 1
fi
mkdir -p "$DIR"
if [ -e "$DIR/.npmrc" ]; then
  echo "error: $DIR/.npmrc exists; refusing to install with a configuration Arth did not write. Remove it and retry." >&2
  exit 1
fi
cp "$LOCK_DIR/package.json" "$LOCK_DIR/package-lock.json" "$DIR/"

VERSION="$(sed -n 's/.*"@anthropic-ai\/claude-agent-sdk": *"\([^"]*\)".*/\1/p' "$DIR/package.json" | head -1)"
echo "[arth] Installing @anthropic-ai/claude-agent-sdk@$VERSION (lockfile-pinned) into $DIR ..."
NPM_HOME="$(mktemp -d)"
trap 'rm -rf "$NPM_HOME"' EXIT
# Two distinct EMPTY config files: npm refuses one file as both user and global config.
: > "$NPM_HOME/userconfig"
: > "$NPM_HOME/globalconfig"
env -i PATH="$PATH" HOME="$NPM_HOME" \
  npm ci --prefix "$DIR" --registry "$REGISTRY" \
    --userconfig "$NPM_HOME/userconfig" --globalconfig "$NPM_HOME/globalconfig" \
    --ignore-scripts --omit=dev --no-audit --no-fund --update-notifier=false

# The SDK's native binary is an OPTIONAL per-platform package; `import()` succeeds
# without it and a run would only fail later. Verify it landed (red team ATTACK-4).
ARCH="$(node -p process.arch)"
LIBC=""
[ -f /etc/alpine-release ] && LIBC="-musl"
PLATFORM_PKG="@anthropic-ai/claude-agent-sdk-linux-$ARCH$LIBC"
if [ ! -f "$DIR/node_modules/$PLATFORM_PKG/package.json" ]; then
  echo "error: $PLATFORM_PKG (the SDK's native binary for this platform) was not installed; local runs would fail. Retry the install." >&2
  exit 1
fi

if ! grep -qs " $DIR " /proc/mounts; then
  echo "[arth] WARNING: $DIR is not a mounted volume; the SDK is lost when this container is recreated." >&2
  echo "[arth]          Mount a volume there (the shipped compose files do: arthai_agent_sdk)." >&2
fi
echo "[arth] Done. Local runs can start now (no restart needed)."
