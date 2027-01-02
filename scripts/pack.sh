#!/usr/bin/env sh
# Pack one pack's npm package for one target (or its source package) as a tarball into <out-dir>.
#   scripts/pack.sh <pack>:<target> <out-dir>    e.g. scripts/pack.sh crew-core:claude artifacts
#   scripts/pack.sh <pack>:source <out-dir>      the pack folder itself, as @<scope>/<pack>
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
if [ "$target" = source ]; then
  node scripts/source-package.mjs "$pack" "dist/$pack/source"
else
  node node_modules/@myszon01/agentic-bundle/bin/agentic-bundle.js build "$target" --npm --out "dist/$pack" --source "packs/$pack"
fi
npm pack "./dist/$pack/$target" --pack-destination "$out"
