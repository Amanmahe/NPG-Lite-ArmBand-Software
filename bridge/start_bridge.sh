#!/bin/sh
# NPG Helper: installs what it needs the first time, then starts bridge.py.
# Mac: double-click START-Mac.command   Linux: sh START-Linux.sh
cd "$(dirname "$0")" || exit 1

pause_exit() {
  printf "\n  Press Enter to close this window..."
  read -r _ || true
  exit "${1:-1}"
}

echo ""
echo "  NPG Helper is starting... please wait."
echo ""

# ---- find Python 3.8+ ----
PY=""
for c in python3 python; do
  if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' >/dev/null 2>&1; then
    PY="$c"; break
  fi
done
if [ -z "$PY" ]; then
  echo "  Python 3 is not installed yet."
  if [ "$(uname)" = "Darwin" ]; then
    echo "  1. The Python website opens now. Download and install Python."
    echo "  2. Double-click START-Mac.command again."
    open "https://www.python.org/downloads/" 2>/dev/null
  else
    echo "  Install it, for example:  sudo apt install python3 python3-venv"
    echo "  Then start this again."
  fi
  pause_exit 1
fi

# ---- a private Python environment in this folder (avoids system restrictions) ----
VENV=".venv"
if [ ! -x "$VENV/bin/python" ]; then
  "$PY" -m venv "$VENV" >/dev/null 2>&1 || rm -rf "$VENV"
fi
if [ -x "$VENV/bin/python" ]; then RUN="$VENV/bin/python"; USERFLAG=""; else RUN="$PY"; USERFLAG="--user"; fi

# ---- install the add-ons the helper needs (first time only) ----
if ! "$RUN" -c 'import websockets, pynput' >/dev/null 2>&1; then
  echo "  Installing helper parts (first time only, needs internet)..."
  "$RUN" -m pip install -q --disable-pip-version-check $USERFLAG websockets pynput \
    || "$RUN" -m pip install -q --disable-pip-version-check $USERFLAG --break-system-packages websockets pynput
  if [ "$(uname)" = "Linux" ]; then
    # optional: uinput key presses (works on Wayland); fine if it fails
    "$RUN" -m pip install -q --disable-pip-version-check $USERFLAG evdev >/dev/null 2>&1 || true
  fi
  if ! "$RUN" -c 'import websockets' >/dev/null 2>&1; then
    echo ""
    echo "  Could not install the helper parts. Check the internet connection and try again."
    pause_exit 1
  fi
fi

"$RUN" bridge.py "$@"
echo ""
echo "  The helper has stopped."
pause_exit 0
