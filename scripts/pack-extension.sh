#!/bin/sh
#
# Packs extension/ into the zip the Chrome Web Store and Edge Add-ons take:
# manifest.json at the top level, nothing but the extension's own files.
#
#   scripts/pack-extension.sh          writes rightread-extension-<version>.zip
#
# Needs python3 (for the zip; no other tool). The zip is not committed.

set -eu
cd "$(dirname "$0")/../extension"

version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' manifest.json)"
[ -n "$version" ] || { echo "no version in manifest.json" >&2; exit 1; }
out="../rightread-extension-$version.zip"

rm -f "$out"
python3 -m zipfile -c "$out" manifest.json background.js options.html options.js icons/
echo "wrote $(cd .. && pwd)/rightread-extension-$version.zip"
python3 -m zipfile -l "$out"
