#!/usr/bin/env sh
# Pack one pack's npm package for one target as a tarball into <out-dir>.
#   scripts/pack.sh <pack>:<target> <out-dir>    e.g. scripts/pack.sh crew-core:claude artifacts
# `node scripts/packages.mjs` lists the entries. The package is built into dist/<pack>/<target>/.
set -eu
entry=${1:?usage: scripts/pack.sh <pack>:<target> [out-dir]}
out=${2:-artifacts}
pack=${entry%%:*}
target=${entry#*:}
if [ "$pack" = "$entry" ] || [ ! -f "packs/$pack/bundle.json" ]; then
  echo "scripts/pack.sh: \"$entry\" is not <pack>:<target> for a pack in packs/" >&2
  exit 2
fi
mkdir -p "$out"
node node_modules/@myszon01/agentic-bundle/bin/agentic-bundle.js build "$target" --npm --out "dist/$pack" --source "packs/$pack"
npm pack "./dist/$pack/$target" --pack-destination "$out"
