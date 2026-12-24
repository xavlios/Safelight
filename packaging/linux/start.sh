#!/bin/sh
set -e
cd "$(dirname "$0")"
./node --disable-warning=ExperimentalWarning setup.js --if-missing
exec ./node --disable-warning=ExperimentalWarning server.js
