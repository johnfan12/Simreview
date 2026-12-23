#!/usr/bin/env bash
# One-line install:
#   curl -fsSL https://raw.githubusercontent.com/johnfan12/Simreview/main/install.sh | bash
# Pass a target to skip the menu:  ... | bash -s -- local|cloudflare|vercel
set -euo pipefail

REPO="${SIMREVIEW_REPO:-johnfan12/Simreview}"
BRANCH="${SIMREVIEW_BRANCH:-main}"
DIR="${SIMREVIEW_DIR:-$HOME/simreview}"

die() { echo "✗ $*" >&2; exit 1; }

command -v node >/dev/null || die "需要 Node.js 20+ / Node.js 20+ is required: https://nodejs.org"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || die "Node.js 版本过低 / too old: $(node -v), need 20+"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" && pwd)"
if [ -f "$HERE/scripts/setup.mjs" ] && [ -f "$HERE/lib/proxy.js" ]; then
  DIR="$HERE"
elif [ -d "$DIR/.git" ]; then
  echo "→ 更新 / Updating $DIR"
  git -C "$DIR" pull --ff-only
elif [ -e "$DIR" ]; then
  die "$DIR 已存在 / already exists. 用 SIMREVIEW_DIR 指定其他目录 / set SIMREVIEW_DIR to another path."
else
  command -v git >/dev/null || die "需要 git / git is required"
  echo "→ 下载 / Downloading $REPO to $DIR"
  git clone --depth 1 --branch "$BRANCH" "https://github.com/$REPO.git" "$DIR"
fi

cd "$DIR"
# When piped from curl, stdin is the script itself: read the menu from the terminal.
if [ ! -t 0 ] && (exec </dev/tty) 2>/dev/null; then
  exec node scripts/setup.mjs "$@" </dev/tty
fi
exec node scripts/setup.mjs "$@"
