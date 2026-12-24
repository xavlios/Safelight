#!/usr/bin/env bash
# Builds a ready-to-run package for the system this runs on, with Node included.
set -euo pipefail
cd "$(dirname "$0")"

case "$(node -p process.platform)" in
  win32) os=windows ;;
  linux) os=linux ;;
  *) echo 'Only Windows and Linux builds are supported.' >&2; exit 1 ;;
esac
name="Safelight-$os-$(node -p process.arch)"
rm -rf dist
mkdir -p dist/safelight
cp -r public server.js setup.js store.js package.json package-lock.json README.md dist/safelight/
cp packaging/$os/* dist/safelight/
(cd dist/safelight && npm ci --omit=dev --no-fund)

runtime="$(node -p 'process.execPath')"
cp "$runtime" dist/safelight/
if [ $os = windows ]; then license="$(dirname "$runtime")/LICENSE"; else license="$(dirname "$runtime")/../LICENSE"; fi
cp "$license" dist/safelight/NODE-LICENSE.txt

cd dist
if [ $os = windows ]; then 7z a -bso0 "$name.zip" safelight; else tar czf "$name.tar.gz" safelight; fi
rm -rf safelight
ls -l
