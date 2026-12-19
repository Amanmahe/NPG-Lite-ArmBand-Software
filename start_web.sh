#!/bin/sh
# Installs the web app's packages (first run) and starts it on http://localhost:3000
cd "$(dirname "$0")/web"
[ -d node_modules ] || npm install
exec npm run dev
