#!/usr/bin/env bash
# Unpacks the finished download, starts it the way a person would, and signs in.
set -euo pipefail
work="$(mktemp -d)"
archive="$(ls "$PWD"/dist/Safelight-*)"
cd "$work"
case "$archive" in
  *.zip) 7z x -bso0 "$archive"; start=('./safelight/Start Safelight.cmd') ;;
  *) tar xzf "$archive"; start=(./safelight/start.sh) ;;
esac
export PORT=4899
# Remove Node from the path so only the bundled copy can be used.
printf 'tester\n739164\n' | PATH="$(echo "$PATH" | tr ':' '\n' | grep -vi node | paste -sd:)" "${start[@]}" > log.txt 2>&1 &
url="http://localhost:$PORT"
for _ in $(seq 30); do curl -fs "$url/" -o /dev/null && break; sleep 1; done
cat log.txt
check() { [ "$2" = "$3" ] && echo "ok: $1" || { echo "FAILED: $1 gave $2, wanted $3"; exit 1; }; }
status() { curl -s -o /dev/null -w '%{http_code}' -H "Origin: $url" "$@"; }
login() { status -D headers.txt -H 'Content-Type: application/json' -d "{\"username\":\"tester\",\"pin\":\"$1\",\"remember\":true}" "$url/api/login"; }
check 'locked without a login' "$(status "$url/api/images")" 401
check 'wrong PIN' "$(login 000001)" 401
check 'right PIN' "$(login 739164)" 204
cookie="$(grep -io '__Host-safelight=[^;]*' headers.txt)"
check 'upload' "$(status -H "Cookie: $cookie" -H 'X-Filename: icon.png' --data-binary @safelight/public/icon-512.png "$url/api/images")" 201
