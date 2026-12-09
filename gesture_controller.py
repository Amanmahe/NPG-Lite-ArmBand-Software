"""
gesture_controller.py
----------------------
BLE + Notch/EMG filter + sliding-window + trained-model pipeline that
detects gestures and maps them to key presses. Default keys:
- Flexion -> Left
- Extension -> Right
- Arm UP + pinch -> Down,  Arm DOWN + pinch -> Up   (accelerometer on)
- Pinch -> Space                                     (accelerometer off)

Features:
- --setup: a setup screen to choose the key for each gesture, accelerometer
  on/off, calibrate every start or reuse the saved calibration, tap/hold, dry
  run, and 1 or 2 players. Saved in controller_config.json.
- 2 players: two bands, each run through the SAME model independently, each
  with its own keys - two people can play one game.
- 300ms debounce time between button presses (tap mode)
- 3-step calibration (UP -> DOWN -> REST) with 2-second countdown

Usage:
    python gesture_controller.py --setup     # setup screen (launcher option 4)
    python gesture_controller.py             # 1 player, arrow keys, calibrate
"""

import argparse
import asyncio
import json
import os
import platform
import queue
import shutil
import subprocess
import sys
import threading
import time
from collections import deque

import numpy as np
from bleak import BleakScanner, BleakClient
import tensorflow as tf
from tensorflow import keras

from controller_settings import (
    ACCEL_ACTIONS, ACTION_LABELS, CONFIG_FILE, DEFAULT_KEYMAP, DEFAULT_REPEAT_MS,
    REPEAT_MS_RANGE,
    KEY_HELP, KEY_TABLE, NO_ACCEL_ACTIONS,
    _key_text, default_player, device_name_matches, key_conflicts,
    load_config, normalize_key, player_actions, save_config,
)

# Keyboard injection is handled by the pluggable backends below. Availability is
# probed and reported at startup by build_key_backend(), not here -- an import
# warning at module load was misleading, since uinput can work perfectly well
# with pynput absent.

# ==============================
# BLE UUIDs
# ==============================
DATA_CHAR_UUID = "beb5483e-36e1-4688-b7f5-ea07361b26a8"
CONTROL_CHAR_UUID = "0000ff01-0000-1000-8000-00805f9b34fb"
IMU_CHAR_UUID = "5a153fa9-7be0-400c-8ef8-d84502b31c4d"
SAMPLES_PER_PACKET = 20
IMU_SAMPLE_LEN = 7

ADC_BITS = "12"
NOTCH_TYPE = 1

# NotchFilter/EXGFilter only have coefficients for these rates. At any other
# rate both filters degrade to an unfiltered pass-through, so the model would be
# fed raw mains-hum-laden samples that look nothing like its training data while
# the UI still shows confident predictions. Fail loudly instead.
SUPPORTED_SAMPLING_RATES = (250, 500)

# How long the main loop waits for the first IMU sample before giving up with an
# explanation instead of printing "Waiting for accelerometer data..." forever.
ACCEL_WAIT_TIMEOUT_S = 20.0

# Each BLE teardown step gets its own budget so one unresponsive board can't
# stall the exit; BLE_SHUTDOWN_TIMEOUT_S is how long main() waits for the BLE
# thread to finish that teardown after Ctrl+C.
DISCONNECT_TIMEOUT_S = 2.0
BLE_SHUTDOWN_TIMEOUT_S = 12.0

# Per-class thresholds used when --class_thresholds is not passed. Derived from
# replay_buffer.npz with tune_thresholds.py for the shipped 4-class model; any
# class name here that the loaded model does not have is ignored (see
# parse_class_thresholds), never a startup error.
DEFAULT_CLASS_THRESHOLDS = "flexion=0.90,extension=0.90,pinch=0.90,rest=0.90"

# --gui: run under controller_gui.py. Progress goes out as "@@{json}" lines the
# window parses instead of \r-redrawn terminal lines, and "stop" on stdin ends
# the run cleanly (keys released, bands disconnected) on every OS.
GUI_MODE = False
_emit_lock = threading.Lock()


def emit(ev, **fields):
    """One machine-readable event line for the Qt window. No-op in a terminal."""
    if not GUI_MODE:
        return
    fields["ev"] = ev
    line = "@@" + json.dumps(fields)
    with _emit_lock:
        print(line, flush=True)

# ==============================
# Filters
# ==============================
class NotchFilter:
    def __init__(self):
        self.z1_1 = self.z2_1 = self.z1_2 = self.z2_2 = 0.0
        self.x_1 = self.x_2 = 0.0
        self.sampling_rate = 0

    def set_sampling_rate(self, sampling_rate):
        self.sampling_rate = sampling_rate

    def process(self, input_val, notch_type):
        if not notch_type:
            return input_val
        output = input_val
        if self.sampling_rate == 500:
            if notch_type == 1:
                self.x_1 = output - (-1.56858163 * self.z1_1) - (0.96424138 * self.z2_1)
                output = 0.96508099 * self.x_1 + -1.56202714 * self.z1_1 + 0.96508099 * self.z2_1
                self.z2_1 = self.z1_1
                self.z1_1 = self.x_1
                self.x_2 = output - (-1.61100358 * self.z1_2) - (0.96592171 * self.z2_2)
                output = 1.0 * self.x_2 + -1.61854514 * self.z1_2 + 1.0 * self.z2_2
                self.z2_2 = self.z1_2
                self.z1_2 = self.x_2
            elif notch_type == 2:
                self.x_1 = output - (-1.40810535 * self.z1_1) - (0.96443153 * self.z2_1)
                output = 0.96508099 * self.x_1 + (-1.40747202 * self.z1_1) + (0.96508099 * self.z2_1)
                self.z2_1 = self.z1_1
                self.z1_1 = self.x_1
                self.x_2 = output - (-1.45687509 * self.z1_2) - (0.96573127 * self.z2_2)
                output = 1.00000000 * self.x_2 + (-1.45839783 * self.z1_2) + (1.00000000 * self.z2_2)
                self.z2_2 = self.z1_2
                self.z1_2 = self.x_2
        elif self.sampling_rate == 250:
            if notch_type == 1:
                self.x_1 = output - (-0.53127491 * self.z1_1) - (0.93061518 * self.z2_1)
                output = 0.93137886 * self.x_1 + (-0.57635175 * self.z1_1) + 0.93137886 * self.z2_1
                self.z2_1 = self.z1_1
                self.z1_1 = self.x_1
                self.x_2 = output - (-0.66243374 * self.z1_2) - (0.93214913 * self.z2_2)
                output = 1.00000000 * self.x_2 + (-0.61881558 * self.z1_2) + 1.00000000 * self.z2_2
                self.z2_2 = self.z1_2
                self.z1_2 = self.x_2
            elif notch_type == 2:
                self.x_1 = output - (-0.05269865 * self.z1_1) - (0.93123336 * self.z2_1)
                output = 0.93137886 * self.x_1 + (-0.11711144 * self.z1_1) + 0.93137886 * self.z2_1
                self.z2_1 = self.z1_1
                self.z1_1 = self.x_1
                self.x_2 = output - (-0.18985625 * self.z1_2) - (0.93153034 * self.z2_2)
                output = 1.00000000 * self.x_2 + (-0.12573985 * self.z1_2) + 1.00000000 * self.z2_2
                self.z2_2 = self.z1_2
                self.z1_2 = self.x_2
        return output


class EXGFilter:
    def __init__(self):
        self.z1 = self.z2 = 0.0
        self.x4 = 0.0
        self.bits_points = 0
        self.sampling_rate = 0

    def set_bits(self, bits, sampling_rate):
        self.sampling_rate = sampling_rate
        self.bits_points = 2 ** int(bits)

    def process(self, input_val, exg_type):
        if not exg_type:
            return input_val
        output = input_val
        if self.sampling_rate == 500 and exg_type == 4:
            self.x4 = output - (-0.82523238 * self.z1) - (0.29463653 * self.z2)
            output = 0.52996723 * self.x4 + -1.05993445 * self.z1 + 0.52996723 * self.z2
            self.z2 = self.z1
            self.z1 = self.x4
        elif self.sampling_rate == 250 and exg_type == 4:
            self.x4 = output - 0.22115344 * self.z1 - 0.18023207 * self.z2
            output = 0.23976966 * self.x4 + -0.47953932 * self.z1 + 0.23976966 * self.z2
            self.z2 = self.z1
            self.z1 = self.x4
        # Unsupported (sampling_rate, exg_type) pair: pass the sample through
        # unfiltered. This used to `return 0.0`, which handed the model an
        # all-zero EMG channel with no error and no gesture ever detected.
        # main() validates sampling_rate against SUPPORTED_SAMPLING_RATES at
        # startup, so this branch should be unreachable in practice.
        return output


# ==============================
# Keyboard backends
# ==============================
# Why not just pynput:
#   1. HOLD DURATION. The original code did press(k) then release(k) with nothing
#      in between, holding the key for <1 ms. Anything that reads key STATE once
#      per frame (SDL, Unity, most games/emulators) has a 16.7 ms window at 60 fps.
#      A sub-millisecond tap lands between polls and is never observed. This is the
# "sometimes it doesn't press" symptom, and it is independent of the library.
#   2. INJECTION LAYER. On Linux pynput uses XTest. XTest events do not reach
#      Wayland-native apps at all, and are ignored by anything reading evdev
#      directly. uinput injects at kernel level, so it is indistinguishable from a
#      real keyboard to X11, Wayland and raw-evdev readers alike.

class NullBackend:
    name = "none (logging only)"

    def __init__(self, hold_s=0.0, keys=()):
        self.hold_s = hold_s
        self.keys = tuple(keys)

    def key_down(self, button):
        pass

    def key_up(self, button):
        pass

    def tap(self, button):
        self.key_down(button)
        time.sleep(self.hold_s)
        self.key_up(button)

    def close(self):
        pass


class UinputBackend:
    """Kernel-level injection via /dev/uinput. Works on X11, Wayland and for
    programs that read evdev directly."""

    name = "uinput (evdev, kernel-level)"

    def __init__(self, hold_s, keys):
        from evdev import UInput, ecodes as e
        self._e = e
        self.hold_s = hold_s
        self.keys = tuple(keys)
        # uinput devices must declare every key they will ever emit up front.
        self._map = {k: getattr(e, KEY_TABLE[k][0]) for k in self.keys}
        caps = {e.EV_KEY: sorted(set(self._map.values()))}
        self._ui = UInput(caps, name="npg-lite-gesture-keyboard", version=1)
        # The compositor/X server has to enumerate the new device before it will
        # accept events from it. Writes issued during this window are silently
        # dropped, which would make the FIRST gesture after startup never register.
        time.sleep(0.5)

    def key_down(self, button):
        self._ui.write(self._e.EV_KEY, self._map[button], 1)
        self._ui.syn()

    def key_up(self, button):
        self._ui.write(self._e.EV_KEY, self._map[button], 0)
        self._ui.syn()

    def tap(self, button):
        self.key_down(button)
        time.sleep(self.hold_s)
        self.key_up(button)

    def close(self):
        try:
            self._ui.close()
        except Exception:
            pass


class PynputBackend:
    name = "pynput (XTest on Linux / Quartz on macOS)"

    def __init__(self, hold_s, keys):
        from pynput.keyboard import Key, Controller
        self.hold_s = hold_s
        self.keys = tuple(keys)
        self._kb = Controller()
        self._map = {}
        for k in self.keys:
            attr = KEY_TABLE[k][1]
            self._map[k] = getattr(Key, attr) if attr else k

    def key_down(self, button):
        self._kb.press(self._map[button])

    def key_up(self, button):
        self._kb.release(self._map[button])

    def tap(self, button):
        self.key_down(button)
        time.sleep(self.hold_s)   # the fix that matters most, whatever the backend
        self.key_up(button)

    def close(self):
        pass


class XdotoolBackend:
    """Last resort. Spawns a process per keystroke (~10-30 ms), so it is slow and
    jittery -- but it is a useful cross-check that the problem is injection."""

    name = "xdotool (subprocess, slow)"

    def __init__(self, hold_s, keys):
        self.hold_s = hold_s
        self.keys = tuple(keys)
        if not shutil.which("xdotool"):
            raise RuntimeError("xdotool not installed")

    def key_down(self, button):
        subprocess.run(["xdotool", "keydown", KEY_TABLE[button][2]], check=False)

    def key_up(self, button):
        subprocess.run(["xdotool", "keyup", KEY_TABLE[button][2]], check=False)

    def tap(self, button):
        self.key_down(button)
        time.sleep(self.hold_s)
        self.key_up(button)

    def close(self):
        pass


def release_all(backend):
    """Unconditionally lift every key we can emit.

    A stuck key in a driving game means the car steers into a wall forever, so
    this is called on shutdown regardless of what we think is held. key_up on a
    key that is already up is harmless.
    """
    for b in getattr(backend, "keys", ()):
        try:
            backend.key_up(b)
        except Exception:
            pass


def describe_session():
    bits = [f"os={platform.system()}"]
    st = os.environ.get("XDG_SESSION_TYPE")
    if st:
        bits.append(f"session={st}")
    if os.environ.get("WAYLAND_DISPLAY"):
        bits.append("wayland=yes")
    if os.environ.get("DISPLAY"):
        bits.append(f"display={os.environ['DISPLAY']}")
    return " ".join(bits)


def build_key_backend(choice, hold_s, keys):
    """Returns (backend, notes). 'auto' prefers uinput on Linux, then pynput.
    `keys` is every canonical key name any player can send."""
    notes = []
    is_linux = platform.system() == "Linux"
    wayland = bool(os.environ.get("WAYLAND_DISPLAY")) or \
        os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland"

    order = {
        "auto": (["uinput", "pynput", "xdotool"] if is_linux else ["pynput"]),
        "uinput": ["uinput"],
        "pynput": ["pynput"],
        "xdotool": ["xdotool"],
        "none": ["none"],
    }[choice]

    for want in order:
        try:
            if want == "uinput":
                if not is_linux:
                    raise RuntimeError("uinput is Linux-only")
                if not os.path.exists("/dev/uinput"):
                    raise RuntimeError("/dev/uinput missing (try: sudo modprobe uinput)")
                if not os.access("/dev/uinput", os.W_OK):
                    raise RuntimeError("/dev/uinput not writable by this user")
                return UinputBackend(hold_s, keys), notes
            if want == "pynput":
                b = PynputBackend(hold_s, keys)
                if is_linux and wayland:
                    notes.append("[WARN] Wayland session + pynput: XTest injection does "
                                 "NOT reach Wayland-native apps. Presses will be "
                                 "logged but many programs will never see them. "
                                 "Use --key_backend uinput.")
                return b, notes
            if want == "xdotool":
                return XdotoolBackend(hold_s, keys), notes
            if want == "none":
                return NullBackend(hold_s, keys), notes
        except Exception as ex:
            notes.append(f" {want}: unavailable ({ex})")

    notes.append(" falling back to logging only")
    return NullBackend(hold_s, keys), notes


def parse_class_thresholds(spec, classes, default, strict=True):
    """'flexion=0.51,extension=0.96' -> {'flexion':0.51, ...}; rest default.

    strict=False is used for the built-in defaults, which are tuned for one
    particular class set. A model trained with different class names must not
    abort startup over thresholds the user never typed - unknown names are just
    skipped and those classes fall back to --confidence_threshold."""
    out = {c: default for c in classes}
    if not spec:
        return out
    skipped = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "=" not in part:
            raise SystemExit(f"--class_thresholds: expected name=value, got '{part}'")
        name, val = part.split("=", 1)
        name = name.strip()
        if name not in out:
            if strict:
                raise SystemExit(f"--class_thresholds: unknown class '{name}'. "
                                 f"Known: {', '.join(classes)}")
            skipped.append(name)
            continue
        out[name] = float(val)
    if skipped:
        print(f"[NOTE] built-in class thresholds for {skipped} do not apply to this "
              f"model (classes: {', '.join(classes)}); those entries were ignored.")
    return out


def key_thread_main(states, backend, q, press_mode="tap", watchdog_s=0.4,
                    poll_s=0.005):
    """Owns the keyboard. Two modes.

    TAP mode: consumes discrete press events from the queue. One gesture = one
    keystroke of key_hold_ms. Good for menus and discrete actions.

    HOLD mode: reconciles "which key SHOULD be down right now" (state.desired_button,
    written by the model thread) against "which key IS down". This is what a
    driving game needs -- it reads key state per frame, so a 60 ms tap gives one
    frame of steering, while a held key steers continuously.

    Either way the send happens off the inference thread, so a blocking backend
    never stalls prediction.

    Serves every player. Tap-mode queue items are (state, key). In hold mode the
    keys that should be down are the UNION over players, so two players mapped
    to the same key cannot lift it out from under each other.
    """
    run = states[0]               # all players share one running flag
    multi = len(states) > 1
    held = set()
    try:
        while run.running:
            if press_mode in ("tap", "repeat"):
                try:
                    who, button = q.get(timeout=0.2)
                except queue.Empty:
                    continue
                t0 = time.perf_counter()
                try:
                    backend.tap(button)
                except Exception as ex:
                    print(f"\r\033[K[ERROR] key send failed ({button}): {ex}")
                    continue
                who.key_ms = (time.perf_counter() - t0) * 1000.0
                emit("key", player=who.label, key=button, kind="tap")
                tag = f"{who.label} " if multi else ""
                print(f"\r\033[K[KEY] {tag}{button.upper():5s} tap "
                      f"[{backend.name.split()[0]}, hold {backend.hold_s*1000:.0f}ms, "
                      f"took {who.key_ms:.1f}ms]"
                      + (f" dropped:{who.dropped_keys}" if who.dropped_keys else ""))
                continue

            # ---- hold mode ----
            now = time.time()
            desired = set()
            chosen = {}
            for st in states:
                k = st.desired_button
                # Watchdog. If predictions stop arriving -- BLE dropout, model
                # thread wedged, laptop suspended -- a held key would stay down
                # forever. Any stall longer than watchdog_s releases.
                last = st.last_pred_time
                if k is not None and last and (now - last) > watchdog_s:
                    if k in held:
                        print(f"\r\033[K[WARN] {st.label}: no prediction for "
                              f"{watchdog_s*1000:.0f}ms -- releasing {k.upper()} "
                              "(watchdog)")
                    k = None
                chosen[st] = k
                if k is not None:
                    desired.add(k)

            if desired != held:
                t0 = time.perf_counter()
                try:
                    for k in held - desired:
                        backend.key_up(k)
                    for k in desired - held:
                        backend.key_down(k)
                except Exception as ex:
                    print(f"\r\033[K[ERROR] key state change failed: {ex}")
                    time.sleep(poll_s)
                    continue
                key_ms = (time.perf_counter() - t0) * 1000.0
                for st in states:
                    st.key_ms = key_ms
                for k in sorted(held - desired):
                    print(f"\r\033[KUP {k.upper():5s} UP")
                for k in sorted(desired - held):
                    who = [st.label for st in states if chosen[st] == k]
                    tag = f" [{'+'.join(who)}]" if multi else ""
                    print(f"\r\033[KDOWN {k.upper():5s} DOWN (holding){tag}")
                held = desired
            for st in states:
                st.held_button = chosen.get(st)
            time.sleep(poll_s)
    finally:
        for k in held:
            try:
                backend.key_up(k)
            except Exception:
                pass
        for st in states:
            st.held_button = None
        release_all(backend)
        backend.close()


# ==============================
# Device resolution
# ==============================
DEFAULT_CHANNELS_PER_DEVICE = 3


def scan_bands(timeout=6.0):
    """Blocking scan, run on the main thread BEFORE any worker starts, so the
    device prompts below are not interleaved with live status output."""
    print(f"[SCAN] Scanning for NPG-Lite bands ({timeout:.0f}s)...")
    devices = asyncio.run(BleakScanner.discover(timeout=timeout))
    found = [d for d in devices if device_name_matches(d.name)]
    return sorted(found, key=lambda d: d.address.upper())


def _pick_one(found, prompt, default_addr=None):
    """Ask for one of `found` by number. Enter picks default_addr if offered."""
    default_idx = None
    for i, d in enumerate(found, 1):
        mark = ""
        if default_addr and d.address == default_addr:
            default_idx = i
            mark = "   <- last used"
        print(f"  {i}) {d.name}  ({d.address}){mark}")
    hint = f" (Enter = {default_idx})" if default_idx else ""
    while True:
        choice = input(f"{prompt} [1-{len(found)}]{hint}: ").strip()
        if not choice and default_idx:
            return found[default_idx - 1]
        if choice.isdigit() and 1 <= int(choice) <= len(found):
            return found[int(choice) - 1]
        print("Invalid choice - type one of the numbers shown above and press Enter.")


def assign_bands(found, n_players, saved_addrs):
    """Returns a list of BLE addresses, one per player.

    saved_addrs: the addresses players used last time (may contain None), so a
    returning pair of players is not asked again unless they want to swap."""
    if len(found) < n_players:
        raise SystemExit(
            f"[ERROR] {n_players} players need {n_players} bands switched on, but "
            f"only {len(found)} was found. Power on every band, keep them close "
            "to the computer, close any other app connected to them, and retry.")

    if n_players == 1:
        if len(found) == 1:
            d = found[0]
            print(f"[OK] Using band {d.name} ({d.address})")
            return [d.address]
        print(f"\nFound {len(found)} NPG-Lite bands:")
        d = _pick_one(found, "Which band should be used?", saved_addrs[0])
        print(f"[OK] Using band {d.name} ({d.address})\n")
        return [d.address]

    by_addr = {d.address: d for d in found}
    if (len(saved_addrs) >= 2 and saved_addrs[0] in by_addr
            and saved_addrs[1] in by_addr and saved_addrs[0] != saved_addrs[1]):
        p1, p2 = saved_addrs[0], saved_addrs[1]
        while True:
            print("\nBands from last time:")
            print(f"  Player 1 -> {by_addr[p1].name}  ({p1})")
            print(f"  Player 2 -> {by_addr[p2].name}  ({p2})")
            c = input("Enter = keep, s = swap players, c = choose again: ").strip().lower()
            if c == "":
                return [p1, p2]
            if c == "s":
                p1, p2 = p2, p1
                continue
            if c == "c":
                break
            print("Type nothing, s or c, then press Enter.")

    print(f"\nFound {len(found)} NPG-Lite bands:")
    d1 = _pick_one(found, "Which band is PLAYER 1 wearing?",
                   saved_addrs[0] if saved_addrs else None)
    rest = [d for d in found if d.address != d1.address]
    if len(rest) == 1:
        d2 = rest[0]
        print(f"Player 2 gets the other band: {d2.name} ({d2.address})")
    else:
        d2 = _pick_one(rest, "Which band is PLAYER 2 wearing?",
                       saved_addrs[1] if len(saved_addrs) > 1 else None)
    print("Tip: not sure which band is which? Flex one arm once it starts - the "
          "status line shows P1 or P2 reacting. Restart and swap if it's wrong.\n")
    return [d1.address, d2.address]


def s_up(st, exit=False):
    """Signed offset from rest_mean at which the UP zone is entered (or exited)."""
    frac = st.pos_exit_frac if exit else st.pos_enter_frac
    return (1.0 if st.up_is_positive else -1.0) * frac * st.up_span


def s_dn(st, exit=False):
    frac = st.pos_exit_frac if exit else st.pos_enter_frac
    return (-1.0 if st.up_is_positive else 1.0) * frac * st.down_span


# ==============================
# Gesture Controller State
# ==============================
class ControllerState:
    """Everything for ONE band / ONE player. With two players there are two of
    these, sharing a running flag (run_flag) and the arming event."""

    def __init__(self, num_channels, window_size, stride, classes, threshold,
                 label="P1", run_flag=None):
        self.label = label
        # Shared between players: Ctrl+C or a failure in one stops everything.
        if run_flag is None:
            run_flag = threading.Event()
            run_flag.set()
        self._run = run_flag
        # Key presses are only sent once EVERY player is ready, so player 2
        # cannot fire keys while player 1 is still calibrating.
        self.armed = threading.Event()
        self.address = None            # BLE address of this player's band
        self.keymap = dict(DEFAULT_KEYMAP)   # action -> key name or None
        self.use_accel = True          # False: pinch = one key, no calibration
        self.calib_values = None       # {"up","down","rest"} medians, for saving
        self.lock = threading.Lock()
        self.num_channels = num_channels
        self.window_size = window_size
        self.stride = stride
        self.classes = classes
        self.threshold = threshold
        self.sampling_rate = None
        
        self.sample_buffer = deque(maxlen=window_size)
        self.new_since_last_window = 0
        
        self.ready_window = None
        self.probs = None
        self.pred_class = "rest"
        self.top_prob = 0.0
        self.status_msg = "connecting..."
        
        # Calibration state
        self.calibrated = False
        self.calibration_data = {"up": [], "down": [], "rest": []}
        self.up_threshold = None
        self.down_threshold = None
        self.rest_mean = None
        self.movement_threshold = None
        
        # Current accelerometer value
        self.current_accel_y = 0.0
        self.accel_lock = threading.Lock()
        
        # Gesture combination tracking with 300ms debounce
        self.last_gesture_time = 0
        self.debounce_time_ms = 300  # 300ms debounce
        self.last_button_pressed = None
        
        # Button press callback
        self.button_callback = None
        
        # Calibration control
        self.calibrating = False
        self.calibration_phase = None  # "up", "down", or "rest"
        self.samples_needed = 50
        self.collected_samples = 0
        self.calibration_step = 0  # 0=up, 1=down, 2=rest
        
        # Countdown before calibration
        self.countdown_active = False
        self.countdown_value = 2  # 2 seconds countdown
        self.countdown_start_time = 0
        
        # Movement detection with hysteresis
        self.accel_history = deque(maxlen=10)
        self.movement_start_time = 0
        self.is_moving = False
        self.movement_direction = None
        self.consecutive_movement_samples = 0
        self.min_movement_samples = 5  # Need 5 consecutive samples of movement
        self.movement_sustain_s = 0.20  # lower to 0.10 if up/down still feels slow
        self.movement_cooldown = 0  # Cooldown after movement stops

        # --- latency fixes ---
        self.infer_stride = 25          # samples between inferences (25 @500Hz = 50ms)
        self.window_ready = threading.Event()
        self.vote_history = deque(maxlen=3)
        self._movement_result = None    # written only by IMU thread
        self.raw_class = "rest"
        self.same_button_ms = 500       # same button cannot repeat inside this window
        self.require_release = True     # gesture must return to rest before re-firing
        self.last_press_by_button = {}  # button -> ms timestamp of last press
        self.blocked_button = None      # button held down, waiting for a release
        # velocity-based movement detection (replaces absolute-position check)
        self.accel_trace = deque(maxlen=256)   # (timestamp, accel_y)
        self.movement_window_s = 0.25          # look back this far to measure motion
        self.velocity_frac = 0.25              # threshold as fraction of calib range
        self.velocity_threshold = None         # set in calculate_thresholds()
        self.up_is_positive = True  # sign of "up" on this axis
        self.last_delta = 0.0

        # POSITION mode: classify where the arm IS (up / rest / down), then pinch fires.
        self.pinch_mode = "position"  # "position" or "velocity"
        self.pos_state = "rest"  # up | rest | down
        self.pos_value = 0.0               # signed, + = toward up, in raw counts
        self.accel_smooth = None           # EMA smoother
        self.accel_smooth_alpha = 0.4
        self.pos_enter_frac = 0.60         # fraction of calib span to ENTER up/down
        self.pos_exit_frac = 0.35          # fraction to fall back to rest (hysteresis)
        self.up_span = None                # |up_mean - rest_mean|
        self.down_span = None              # |down_mean - rest_mean|
        self.nonrest_since = None          # for the posture-drift warning
        self.blocked_gesture = None        # gesture held down, waiting for release
        self.infer_ms = 0.0
        self.key_ms = 0.0
        self.dropped_keys = 0
        # Per-class confidence thresholds. A single global threshold cannot serve
        # flexion and extension at once: measured on replay_buffer.npz, extension
        # reaches p=0.90 after 45 samples of gesture in the window while flexion
        # needs 80 for the same. With one threshold, flexion sits in the ambiguous
        # band far longer, the vote keeps failing, and you have to hold the gesture.
        self.class_thresholds = {}
        self.active_thr = 0.0
        # hold mode
        self.press_mode = "tap"  # "tap" or "hold"
        self.desired_button = None     # what SHOULD be down now (model thread writes)
        self.held_button = None        # what IS down (key thread writes; display only)
        self.last_pred_time = 0.0      # watchdog feed
        self.hold_votes = 3            # votes needed to KEEP holding (see below)

    @property
    def running(self):
        return self._run.is_set()

    @running.setter
    def running(self, value):
        if value:
            self._run.set()
        else:
            self._run.clear()

    def set_button_callback(self, callback):
        """Set callback function for button presses"""
        self.button_callback = callback
    
    def is_debounced(self, button=None):
        """Global debounce, plus a longer per-button cooldown when `button` is given.
        The global one stops two DIFFERENT buttons firing back to back; the
        per-button one stops the SAME button repeating."""
        now = time.time() * 1000
        if now - self.last_gesture_time < self.debounce_time_ms:
            return False
        if button is not None:
            last = self.last_press_by_button.get(button, 0.0)
            if now - last < self.same_button_ms:
                return False
        return True

    def update_release_gate(self, current_gesture):
        """Clear the hold-block as soon as the gesture changes.

        Keyed on the GESTURE, not the button. In position mode one pinch can map
        to different buttons as the arm moves, so blocking the button would let a
        single held pinch fire UP and then DOWN. Blocking the gesture gives one
        press per pinch. Must be fed the raw voted gesture every prediction -- a
        debounce-filtered value would read as a release and defeat the gate.
        """
        if self.blocked_gesture is not None and current_gesture != self.blocked_gesture:
            self.blocked_gesture = None
            self.blocked_button = None

    def is_blocked(self, gesture):
        return self.require_release and gesture == self.blocked_gesture
    
    def start_calibration_sequence(self):
        """Start the 3-step calibration sequence with countdown"""
        self.calibrating = True
        self.calibration_step = 0
        self.calibration_data = {"up": [], "down": [], "rest": []}
        self.countdown_active = True
        self.countdown_value = 2
        self.countdown_start_time = time.time()
        
        print("\n" + "="*60)
        print(f"[CAL] CALIBRATION SEQUENCE STARTING - {self.label}")
        print("="*60)
        print("\nYou will be guided through 3 steps:")
        print(" 1 UP position")
        print(" 2 DOWN position")
        print(" 3 REST position")
        print("\nEach step has a 2-second countdown to prepare.")
        print("Please follow the instructions carefully.\n")
        
        return True
    
    def get_calibration_phase_info(self):
        """Get current calibration phase information"""
        if self.calibration_step == 0:
            return "UP", "UP Hold your hand UP", "Raise your hand above neutral position"
        elif self.calibration_step == 1:
            return "DOWN", "DOWN Hold your hand DOWN", "Lower your hand below neutral position"
        else:
            return "REST", "REST REST your hand", "Keep your hand relaxed and still"
    
    def collect_calibration_sample(self):
        """Collect accelerometer sample during calibration"""
        if not self.calibrating:
            return False
        
        # Check if countdown is active
        if self.countdown_active:
            elapsed = time.time() - self.countdown_start_time
            remaining = max(0, 2 - elapsed)
            
            if remaining > 0:
                phase_name, _, _ = self.get_calibration_phase_info()
                # Show countdown
                if GUI_MODE:
                    _, instruction, detail = self.get_calibration_phase_info()
                    emit("cal", player=self.label, phase=phase_name,
                         text=instruction, detail=detail,
                         countdown=round(remaining, 1), progress=0.0,
                         step=self.calibration_step + 1)
                    return False
                countdown_dots = "." * int((2 - remaining) * 5)  # Create animation effect
                print(f"\r[TIME] Get ready for {phase_name}: {remaining:.1f}s {countdown_dots}", end="")
                return False
            else:
                self.countdown_active = False
                phase_name, instruction, detail = self.get_calibration_phase_info()
                print(f"\n[OK] {phase_name} - {instruction}")
                print(f" {detail}")
                print(f"[DATA] Recording {self.samples_needed} samples...")
                self.collected_samples = 0
                return False
        
        with self.accel_lock:
            accel_value = self.current_accel_y
        
        # Determine current phase
        if self.calibration_step == 0:
            phase = "up"
            phase_name = "UP"
        elif self.calibration_step == 1:
            phase = "down"
            phase_name = "DOWN"
        else:
            phase = "rest"
            phase_name = "REST"
        
        self.calibration_data[phase].append(accel_value)
        self.collected_samples += 1
        
        # Show progress every 5 samples
        if GUI_MODE:
            _, instruction, detail = self.get_calibration_phase_info()
            emit("cal", player=self.label, phase=phase_name, text=instruction,
                 detail=detail, countdown=None,
                 progress=round(self.collected_samples / self.samples_needed, 3),
                 step=self.calibration_step + 1)
        elif self.collected_samples % 5 == 0 or self.collected_samples == self.samples_needed:
            progress = int((self.collected_samples / self.samples_needed) * 100)
            bar_length = 20
            filled = int((progress / 100) * bar_length)
            bar = "#" * filled + "." * (bar_length - filled)
            print(f"\r {phase_name}: [{bar}] {progress}% ({self.collected_samples}/{self.samples_needed})", end="")
        
        if self.collected_samples >= self.samples_needed:
            print(f"\n [OK] {phase_name} calibration complete! ({self.collected_samples} samples)")
            self.calibration_step += 1
            self.collected_samples = 0
            
            if self.calibration_step == 1:
                print("\n" + "-"*40)
                print("Step 2: DOWN position")
                print("-"*40)
                self.countdown_active = True
                self.countdown_value = 2
                self.countdown_start_time = time.time()
                print("[TIME] Get ready for DOWN: 2.0s ...")
                
            elif self.calibration_step == 2:
                print("\n" + "-"*40)
                print("Step 3: REST position")
                print("-"*40)
                self.countdown_active = True
                self.countdown_value = 2
                self.countdown_start_time = time.time()
                print("[TIME] Get ready for REST: 2.0s ...")
                
            else:
                # All calibration complete
                self.calibrating = False
                self.calculate_thresholds()
                return True
        
        return False
    
    def calculate_thresholds(self):
        """Calculate thresholds from calibration data"""
        if len(self.calibration_data["up"]) < self.samples_needed or \
           len(self.calibration_data["down"]) < self.samples_needed or \
           len(self.calibration_data["rest"]) < self.samples_needed:
            print("[ERROR] Calibration incomplete! Please run calibration again.")
            return False
        
        # Median, not mean: one twitch during a 50-sample hold used to drag the
        # mean several hundred counts and shift every threshold derived from it.
        up_mean = float(np.median(self.calibration_data["up"]))
        down_mean = float(np.median(self.calibration_data["down"]))
        self.rest_mean = float(np.median(self.calibration_data["rest"]))
        up_sd = float(np.std(self.calibration_data["up"]))
        down_sd = float(np.std(self.calibration_data["down"]))
        rest_sd = float(np.std(self.calibration_data["rest"]))
        return self.apply_calibration(up_mean, down_mean, self.rest_mean,
                                      (up_sd, down_sd, rest_sd))

    def apply_calibration(self, up_mean, down_mean, rest_mean, sds=None,
                          source="measured"):
        """Derive every threshold from the three pose medians. Used both right
        after calibrating and when reusing a calibration saved for this band.
        `sds` (spread of each pose) is only known for a fresh calibration."""
        self.rest_mean = float(rest_mean)
        self.calib_values = {"up": float(up_mean), "down": float(down_mean),
                             "rest": float(rest_mean)}

        # Calculate thresholds (midpoint between means)
        self.up_threshold = (up_mean + self.rest_mean) / 2
        self.down_threshold = (down_mean + self.rest_mean) / 2
        
        # Calculate movement threshold based on up/down difference
        movement_range = abs(up_mean - down_mean)
        self.movement_threshold = movement_range * 0.3  # kept for display only

        # Velocity threshold: how much accel must CHANGE within movement_window_s
        # to count as a deliberate move. Derived from the calibrated sweep range,
        # so it scales with however the band is worn.
        self.velocity_threshold = movement_range * self.velocity_frac
        self.up_is_positive = up_mean > down_mean

        # POSITION mode spans, measured from rest toward each extreme
        self.up_span = abs(up_mean - self.rest_mean)
        self.down_span = abs(down_mean - self.rest_mean)
        self.pos_state = "rest"
        self.accel_smooth = None
        
        self.calibrated = True
        self.status_msg = "Calibrated successfully!"
        
        print("\n" + "="*50)
        if source == "saved":
            print(f"[OK] {self.label}: USING SAVED CALIBRATION for this band")
        else:
            print(f"[OK] {self.label}: CALIBRATION COMPLETE!")
        print("="*50)
        print(f" UP mean: {up_mean:.2f}")
        print(f" REST mean: {self.rest_mean:.2f}")
        print(f" DOWN mean: {down_mean:.2f}")
        print(f" Range: {movement_range:.0f} | 'up' is "
              f"{'increasing' if self.up_is_positive else 'decreasing'} accel_y")
        if sds is not None:
            up_sd, down_sd, rest_sd = sds
            print(f" spread (std): up {up_sd:.0f} rest {rest_sd:.0f} down {down_sd:.0f}")
        print(f" up span {self.up_span:.0f} | down span {self.down_span:.0f}")
        if self.pinch_mode == "position":
            print(f" UP when accel passes {self.rest_mean + s_up(self):.0f} "
                  f"(back to rest below {self.rest_mean + s_up(self, exit=True):.0f})")
            print(f" DOWN when accel passes {self.rest_mean + s_dn(self):.0f} "
                  f"(back to rest above {self.rest_mean + s_dn(self, exit=True):.0f})")
        else:
            print(f" Velocity threshold: {self.velocity_threshold:.0f} "
                  f"per {self.movement_window_s*1000:.0f} ms")
        print("="*50)

        # Sanity checks. A bad calibration here is what produced the original
        # "DOWN armed while stationary" behaviour, so say so loudly now instead.
        lo, hi = min(up_mean, down_mean), max(up_mean, down_mean)
        if not (lo < self.rest_mean < hi):
            print("[WARN] WARNING: REST is NOT between UP and DOWN. Your rest pose "
                  "overlaps an extreme -- pinch will fire that direction while idle.")
            print(" Recalibrate, holding REST in the exact pose you actually "
                  "play in.")
        if sds is not None and \
                min(self.up_span, self.down_span) < 3 * max(sds):
            print("[WARN] WARNING: poses are barely separated relative to how much "
                  "you wobbled. Hold each position still, or move further.")
        if min(self.up_span, self.down_span) < 500:
            print("[WARN] WARNING: one span is tiny -- up/down will be unreliable.")
        if source == "saved":
            print("[NOTE] If up/down feels wrong (band moved, new posture), restart "
                  "and choose to calibrate.")
        return True
    
    def _update_movement(self, current_accel):
        """Velocity-based movement detection. MUTATES state, so it is called from
        exactly ONE place: update_accel(), i.e. the IMU notify callback.

        The previous version compared the instantaneous reading against rest_mean
        captured once at calibration. That is a POSITION test, not a movement
        test: if the arm settles anywhere other than the calibrated rest pose,
        one direction stays permanently armed and every pinch fires it. Measured
        on a real session -- calibrated rest -5167, actual resting accel ~-8600 --
        6 of 13 stationary readings satisfied "moving down".

        This version measures how much accel_y CHANGED over the last
        movement_window_s. Stationary means zero change at any pose, so posture
        drift and gravity offset no longer matter and rest_mean is not consulted.
        """
        now = time.time()
        self.accel_trace.append((now, current_accel))

        if self.velocity_threshold is None:
            self._movement_result = None
            return

        if self.movement_cooldown > 0:
            self.movement_cooldown -= 1
            self._movement_result = None
            return

        # newest sample that is at least movement_window_s old (deque is oldest-first)
        ref_val = None
        for t, v in self.accel_trace:
            if now - t >= self.movement_window_s:
                ref_val = v
            else:
                break

        if ref_val is None:          # not enough history spanning the window yet
            self._movement_result = None
            return

        delta = current_accel - ref_val
        self.last_delta = delta

        if abs(delta) < self.velocity_threshold:
            self.consecutive_movement_samples = 0
            self.is_moving = False
            self.movement_direction = None
            self._movement_result = None
            return

        moving_positive = delta > 0
        direction = "up" if (moving_positive == self.up_is_positive) else "down"

        if self.movement_direction != direction:
            self.movement_direction = direction
            self.movement_start_time = now

        self.is_moving = True
        if now - self.movement_start_time > self.movement_sustain_s:
            self._movement_result = direction
        else:
            self._movement_result = None

    def _update_position(self, current_accel):
        """Classify WHERE the arm is: up / rest / down. MUTATES state, so it is
        called from exactly ONE place: update_accel().

        Hysteresis is the whole point. A single threshold at the midpoint chatters
        while you hold near it, and every chatter looks like a fresh release to the
        gating layer. Entering a zone needs pos_enter_frac of the calibrated span;
        leaving it only happens below pos_exit_frac. Values are smoothed first so
        IMU noise cannot flip the state on one sample.
        """
        if self.up_span is None or self.down_span is None:
            return

        if self.accel_smooth is None:
            self.accel_smooth = current_accel
        else:
            self.accel_smooth += self.accel_smooth_alpha * (current_accel - self.accel_smooth)

        sign = 1.0 if self.up_is_positive else -1.0
        # v > 0 means "toward up", regardless of which way the axis points
        v = sign * (self.accel_smooth - self.rest_mean)
        self.pos_value = v

        up_enter = self.pos_enter_frac * self.up_span
        up_exit = self.pos_exit_frac * self.up_span
        down_enter = self.pos_enter_frac * self.down_span
        down_exit = self.pos_exit_frac * self.down_span

        if v >= up_enter:
            self.pos_state = "up"
        elif v <= -down_enter:
            self.pos_state = "down"
        elif self.pos_state == "up" and v < up_exit:
            self.pos_state = "rest"
        elif self.pos_state == "down" and v > -down_exit:
            self.pos_state = "rest"

        # posture-drift tracking: if we never come back to rest, the calibration
        # no longer matches how the arm is actually being held.
        if self.pos_state == "rest":
            self.nonrest_since = None
        elif self.nonrest_since is None:
            self.nonrest_since = time.time()

    def get_position(self):
        """Pure read. Safe from any thread."""
        return self.pos_state

    def get_movement(self):
        """Pure read. Safe to call from any thread, any rate."""
        return self._movement_result

    def map_gesture_to_button(self, current_gesture, accel_value):
        """PURE mapping: gesture -> button, or None. No debounce, no gating.
        Gating happens in the model thread so that the release gate can see the
        raw, unfiltered mapping every prediction."""
        if not self.calibrated:
            return None

        keys = self.keymap
        if current_gesture == "pinch":
            if not self.use_accel:
                # Accelerometer off: pinch is just one more key.
                return keys.get("pinch")
            if self.pinch_mode == "position":
                # Where the arm IS decides the key; the pinch is the trigger.
                # pos_state is hysteretic, so it does not chatter at the boundary.
                where = self.get_position()
            else:
                # velocity mode: the pinch must coincide with actual motion
                where = self.get_movement()     # read-only, no side effects
            if where == "up":
                return keys.get("pinch_up")
            if where == "down":
                return keys.get("pinch_down")
            return None

        if current_gesture in ("flexion", "extension"):
            return keys.get(current_gesture)
        return None

    def update_accel(self, accel_y):
        """Called from the IMU notify handler. Sole driver of the movement
        state machine."""
        with self.accel_lock:
            self.current_accel_y = accel_y
        self._update_position(accel_y)
        self._update_movement(accel_y)

    def record_button_press(self, button, gesture=None):
        """Record a button press for debounce tracking"""
        now = time.time() * 1000
        self.last_gesture_time = now
        self.last_press_by_button[button] = now
        self.last_button_pressed = button
        self.blocked_button = button
        self.blocked_gesture = gesture   # held: no re-fire until the gesture changes


# ==============================
# BLE handling
# ==============================
def ble_thread_main(states):
    """Connects every player's band (state.address) and feeds each band's
    samples into ITS OWN state only. Each band is a complete 6-channel input
    (3 EMG + its own 3 accel), so both players run the same model independently.
    """
    run_flag = states[0]          # shared running flag

    def fail(msg):
        """Single place where a BLE problem becomes visible to the rest of the app.
        Previously an exception anywhere in run() escaped asyncio.run() inside this
        daemon thread: the thread died, state.running stayed True, status_msg stayed
        'connecting...', and the main loop printed 'Waiting for accelerometer
        data...' forever with no error and no exit."""
        for st in states:
            st.status_msg = f"ERROR: {msg}"
        run_flag.running = False
        print(f"\r\033[K[ERROR] BLE: {msg}")
        emit("error", msg=f"Bluetooth: {msg}")

    def make_imu_handler(st, latest_accel, accel_lock):
        def handle_imu_notify(_, data: bytearray):
            if len(data) == 0 or len(data) % IMU_SAMPLE_LEN != 0:
                return
            n_samples = len(data) // IMU_SAMPLE_LEN
            offset = (n_samples - 1) * IMU_SAMPLE_LEN
            ax = int.from_bytes(data[offset + 1:offset + 3], "big", signed=True)
            ay = int.from_bytes(data[offset + 3:offset + 5], "big", signed=True)
            az = int.from_bytes(data[offset + 5:offset + 7], "big", signed=True)
            with accel_lock:
                latest_accel[0] = ax
                latest_accel[1] = ay
                latest_accel[2] = az
            st.update_accel(ay)
        return handle_imu_notify

    def make_handler(st, channels, notch_filters, emg_filters,
                     latest_accel, accel_lock):
        expected_len = SAMPLES_PER_PACKET * (1 + channels * 2)

        def handle_notify(_, data: bytearray):
            if len(data) != expected_len:
                return
            with accel_lock:
                accel_now = latest_accel.copy()
            emit = False
            offset = 0
            for _ in range(SAMPLES_PER_PACKET):
                sample = np.empty(channels + 3, dtype=np.float32)
                for ch in range(channels):
                    raw_val = (data[offset + 1 + ch * 2] << 8) | data[offset + 2 + ch * 2]
                    notched = notch_filters[ch].process(raw_val, NOTCH_TYPE)
                    sample[ch] = emg_filters[ch].process(notched, 4)
                sample[channels:] = accel_now
                offset += 1 + channels * 2
                with st.lock:
                    st.sample_buffer.append(sample)
                    st.new_since_last_window += 1
                    if (len(st.sample_buffer) == st.window_size
                            and st.new_since_last_window >= st.infer_stride):
                        st.ready_window = np.array(st.sample_buffer, dtype=np.float32)
                        st.new_since_last_window = 0
                        emit = True
            # The gesture/button check runs in the model thread, once per new
            # prediction, not here per sample.
            if emit:
                st.window_ready.set()
        return handle_notify

    async def run():
        channels = DEFAULT_CHANNELS_PER_DEVICE
        # `clients` is appended to as soon as each connect succeeds, and the
        # whole block below sits inside one try/finally, so a failure partway
        # through a multi-board connect still tears down the boards that DID
        # come up instead of leaving them connected and streaming.
        clients = []
        try:
            for st in states:
                notch_filters, emg_filters = [], []
                for _ in range(channels):
                    nf = NotchFilter()
                    nf.set_sampling_rate(st.sampling_rate)
                    notch_filters.append(nf)
                    ef = EXGFilter()
                    ef.set_bits(ADC_BITS, st.sampling_rate)
                    emg_filters.append(ef)
                latest_accel = np.zeros(3, dtype=np.float32)
                accel_lock = threading.Lock()

                st.status_msg = f"connecting ({st.address})..."
                print(f"[LINK] {st.label}: connecting to {st.address}...")
                emit("stage", text=f"Connecting to {st.label}'s band...")
                client = BleakClient(st.address)
                # Registered BEFORE connect() so a timeout still gets cleaned up.
                clients.append((st, client))
                try:
                    await asyncio.wait_for(client.connect(), timeout=15.0)
                except asyncio.TimeoutError:
                    fail(f"timed out connecting to {st.label} ({st.address}) after 15s")
                    return
                except Exception as ex:
                    fail(f"could not connect to {st.label} ({st.address}): {ex}")
                    return
                try:
                    await client.start_notify(
                        DATA_CHAR_UUID,
                        make_handler(st, channels, notch_filters, emg_filters,
                                     latest_accel, accel_lock))
                except Exception as ex:
                    fail(f"could not subscribe to EMG data on {st.label}: {ex}")
                    return
                try:
                    await client.start_notify(
                        IMU_CHAR_UUID, make_imu_handler(st, latest_accel, accel_lock))
                    print(f"[IMU] IMU notifications started for {st.label}")
                except Exception as e:
                    print(f"[WARN] (warning) IMU characteristic not available for "
                          f"{st.label} ({e})")
            print(f"[OK] Connected to {len(clients)} band(s)")

            try:
                await asyncio.gather(*(c.write_gatt_char(CONTROL_CHAR_UUID, b"STOP", response=True)
                                       for _, c in clients))
                await asyncio.sleep(0.1)
                await asyncio.gather(*(c.write_gatt_char(CONTROL_CHAR_UUID, b"START", response=True)
                                       for _, c in clients))
            except Exception as ex:
                fail(f"could not start streaming: {ex}")
                return
            for st in states:
                st.status_msg = "streaming"
            emit("stage", text="Connected - streaming")
            print("[DATA] Streaming started.\n")

            # Samples are pushed straight from the notify handlers, so all this
            # loop does is notice a dropped link (which would otherwise just
            # freeze that player's predictions with no error).
            while run_flag.running:
                await asyncio.sleep(0.25)
                for st, c in clients:
                    if not c.is_connected:
                        fail(f"{st.label}'s band disconnected while streaming")
                        return
        finally:
            await shutdown([c for _, c in clients])

    async def shutdown(clients):
        """Best-effort teardown, individually timed out per step. This used to
        sit at the end of run() outside any finally:, so every early `return`
        (dropped link, channel mismatch) skipped it entirely and left the board
        connected and streaming."""
        async def attempt(coro):
            try:
                await asyncio.wait_for(coro, timeout=DISCONNECT_TIMEOUT_S)
            except Exception:
                pass  # already gone / unresponsive

        for c in clients:
            await attempt(c.write_gatt_char(CONTROL_CHAR_UUID, b"STOP", response=True))
            await attempt(c.stop_notify(DATA_CHAR_UUID))
            await attempt(c.stop_notify(IMU_CHAR_UUID))
            await attempt(c.disconnect())

    try:
        asyncio.run(run())
    except Exception as ex:
        fail(f"BLE thread crashed: {ex}")


# ==============================
# Model inference thread
# ==============================
class FastPredictor:
    """Traced-graph wrapper. Measured on this model, window (1,250,6), CPU:
        model.predict(x, verbose=0)   ~63 ms mean, 204 ms max
        model(x, training=False)     ~253 ms mean   <-- worse, do not use
        this class                   ~4.2 ms mean, 5.5 ms max
    Normalisation is folded into the graph so it also runs in C++."""

    def __init__(self, model, mean, std, window_size, num_channels):
        mean = np.asarray(mean, dtype=np.float32).reshape(1, 1, -1)
        std = np.asarray(std, dtype=np.float32).reshape(1, 1, -1)
        std = np.where(std < 1e-8, 1.0, std)   # guard zero-variance channel
        self._mean = tf.constant(mean)
        self._std = tf.constant(std)
        self._model = model

        sig = [tf.TensorSpec([1, window_size, num_channels], tf.float32)]

        @tf.function(input_signature=sig, reduce_retracing=True)
        def _graph(w):
            return self._model((w - self._mean) / self._std, training=False)

        self._graph = _graph
        # One model serves every player. Inference is ~4 ms, so serialising
        # the calls costs nothing and avoids relying on concurrent-call safety.
        self._lock = threading.Lock()
        # trace now, at startup, not on the first gesture
        self._graph(tf.zeros([1, window_size, num_channels], tf.float32))

    def __call__(self, window):
        x = tf.convert_to_tensor(window[np.newaxis, ...], dtype=tf.float32)
        with self._lock:
            return self._graph(x)[0].numpy()


def model_thread_main(state, predictor, threshold, votes_needed=2):
    """Blocks on an event instead of polling. Runs the vote, then does the
    button check once per new prediction."""
    consecutive_errors = 0
    while state.running:
        if not state.window_ready.wait(timeout=0.2):
            continue
        state.window_ready.clear()

        with state.lock:
            window = state.ready_window
            state.ready_window = None
        if window is None:
            continue

        t0 = time.perf_counter()
        try:
            probs = predictor(window)
        except Exception as ex:
            # Without this the daemon thread dies silently and the status line
            # freezes on the last prediction forever, with no error anywhere.
            consecutive_errors += 1
            state.status_msg = f"ERROR: inference failed ({ex})"
            print(f"\r\033[K[ERROR] {state.label}: inference failed "
                  f"({consecutive_errors}): {ex}")
            if consecutive_errors >= 5:
                print("[ERROR] inference failed 5x in a row -- stopping.")
                state.running = False
            time.sleep(0.05)
            continue
        consecutive_errors = 0
        infer_ms = (time.perf_counter() - t0) * 1000.0

        top_idx = int(np.argmax(probs))
        top_prob = float(probs[top_idx])
        label = state.classes[top_idx]
        # Threshold belongs to the class being proposed, not to the pipeline.
        thr = state.class_thresholds.get(label, threshold)
        state.active_thr = thr
        candidate = label if top_prob >= thr else "rest"

        state.vote_history.append(candidate)
        prev = state.pred_class
        voted = "rest"
        if len(state.vote_history) == state.vote_history.maxlen:
            counts = {}
            for lbl in state.vote_history:
                counts[lbl] = counts.get(lbl, 0) + 1
            best = max(counts, key=counts.get)
            # Asymmetric vote. Entering a gesture needs votes_needed; STAYING in
            # one only needs hold_votes (<= votes_needed). Without this, a single
            # dropped window mid-gesture drops the vote below threshold and the
            # held key flickers -- which in a driving game is steering stutter.
            # hold_votes is also what sets release latency: the key lifts as soon
            # as fewer than hold_votes of the last `votes` windows are the gesture.
            if prev != "rest" and counts.get(prev, 0) >= state.hold_votes:
                voted = prev
            elif counts[best] >= votes_needed:
                voted = best

        with state.lock:
            state.probs = probs
            state.top_prob = top_prob
            state.raw_class = candidate
            state.pred_class = voted
            state.infer_ms = infer_ms

        state.last_pred_time = time.time()   # feeds the hold-mode watchdog

        # button check: once per prediction (~20/sec), not per sample (~500/sec).
        # Nothing fires until every player is calibrated (state.armed).
        if state.calibrated and state.armed.is_set():
            with state.accel_lock:
                accel_val = state.current_accel_y

            button = state.map_gesture_to_button(voted, accel_val)

            if state.press_mode == "hold":
                # Publish intent only. No debounce, no release gate, no per-button
                # cooldown: those exist to stop ONE gesture producing repeated
                # discrete taps, which is the opposite of what hold mode wants.
                state.desired_button = button
            elif state.button_callback:
                # Order matters. Feed the gate the RAW voted gesture every
                # prediction, before any debounce filtering -- otherwise a
                # debounce-suppressed None reads as "released" and re-arms
                # instantly, which is exactly the auto-repeat we are killing.
                state.update_release_gate(voted)
                if button and not state.is_blocked(voted) and state.is_debounced(button):
                    state.button_callback(button)
                    state.record_button_press(button, voted)


# ==============================
# Terminal setup screen (--setup). The Qt window is controller_gui.py.
# ==============================
def print_settings(cfg):
    print()
    print("=" * 56)
    print("  Gesture Controller - settings")
    print("=" * 56)
    print(f"  Players     : {cfg['players']}"
          + ("   (one band each, same model)" if cfg["players"] == 2 else ""))
    print("  Press mode  : " + {
        "hold": "HOLD   - key stays down while you hold the gesture",
        "repeat": f"REPEAT - tapped every {cfg['repeat_ms']} ms while you hold the gesture",
    }.get(cfg["press_mode"], "TAP    - one gesture = one key press"))
    print("  Send keys   : " + ("NO - dry run, only shows what it detects"
                                if cfg["dry_run"] else "yes"))
    for i in range(cfg["players"]):
        p = cfg["player_settings"][i]
        print()
        print(f"  Player {i + 1}")
        if p["use_accel"]:
            saved = p["address"] in cfg["calibrations"] if p["address"] else False
            print("    Accelerometer : ON  (arm position picks the pinch key)")
            if p["calibrate"]:
                print("    Calibration   : calibrate every start")
            else:
                print("    Calibration   : reuse saved"
                      + ("" if saved else "  (none saved yet - will calibrate once)"))
        else:
            print("    Accelerometer : OFF (pinch is one key, no calibration)")
        for a in player_actions(p):
            print(f"    {ACTION_LABELS[a]:28s} -> {_key_text(p['keys'].get(a))}")
    clash = key_conflicts(cfg)
    if clash:
        print()
        print(f"  [WARN] both players use: {', '.join(sorted(k.upper() for k in clash))}")
    print("=" * 56)


def ask(prompt, default):
    ans = input(f"{prompt} [{default}]: ").strip()
    return ans if ans else str(default)


def ask_yes_no(prompt, default):
    d = "y" if default else "n"
    while True:
        ans = ask(f"{prompt} (y/n)", d).lower()
        if ans in ("y", "yes"):
            return True
        if ans in ("n", "no"):
            return False
        print("  Type y or n and press Enter.")


def ask_key(prompt, default):
    while True:
        ans = ask(prompt, default if default else "none")
        try:
            return normalize_key(ans)
        except ValueError:
            print(f"  Unknown key '{ans}'. Use one of: {KEY_HELP}")


def edit_settings(cfg):
    print("\nPress Enter to keep the value shown in [brackets].\n")
    while True:
        n = ask("How many players / bands? (1 or 2)", cfg["players"])
        if n in ("1", "2"):
            cfg["players"] = int(n)
            break
        print("  Type 1 or 2.")
    while True:
        m = ask("Press mode: t = TAP (one press)  r = REPEAT (press again and "
                "again while held)  h = HOLD (key stays down)",
                cfg["press_mode"][0]).lower()
        if m in ("t", "tap", "r", "repeat", "h", "hold"):
            cfg["press_mode"] = {"t": "tap", "r": "repeat", "h": "hold"}[m[0]]
            break
        print("  Type t, r or h.")
    if cfg["press_mode"] == "repeat":
        lo, hi = REPEAT_MS_RANGE
        while True:
            v = ask(f"Repeat every how many ms? ({lo}-{hi}, smaller = faster)",
                    cfg["repeat_ms"])
            if v.isdigit() and lo <= int(v) <= hi:
                cfg["repeat_ms"] = int(v)
                break
            print(f"  Type a number from {lo} to {hi}.")
    cfg["dry_run"] = not ask_yes_no("Send real key presses? (n = dry run, test safely)",
                                    not cfg["dry_run"])

    for i in range(cfg["players"]):
        p = cfg["player_settings"][i]
        print(f"\n--- Player {i + 1} ---")
        p["use_accel"] = ask_yes_no(
            "Use the accelerometer? (y = arm UP/DOWN + pinch give two keys, "
            "n = pinch is one key)", p["use_accel"])
        if p["use_accel"]:
            p["calibrate"] = ask_yes_no(
                "Calibrate at every start? (n = reuse the last calibration "
                "saved for this band)", p["calibrate"])
        print(f"  Keys: {KEY_HELP}")
        for a in player_actions(p):
            p["keys"][a] = ask_key(f"  Key for {ACTION_LABELS[a]}", p["keys"].get(a))


def run_setup(cfg, path):
    """The setup screen. Returns the config to run with, or None to quit."""
    while True:
        print_settings(cfg)
        c = input("Enter = START   e = change settings   q = quit : ").strip().lower()
        if c == "":
            return cfg
        if c in ("q", "quit", "exit"):
            return None
        if c in ("e", "edit", "c", "change"):
            edit_settings(cfg)
            save_config(cfg, path)
            continue
        print("Type nothing (just Enter), e or q.")


# ==============================
# Main function
# ==============================
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model_dir", default="gesture_model")
    ap.add_argument("--confidence_threshold", type=float, default=0.90,
               help="minimum top-class probability per window (default 0.90; a "
                    "majority vote over --votes windows provides extra stability)")
    ap.add_argument("--debounce_ms", type=int, default=300,
                   help="debounce time in ms between button presses (default: 300ms)")
    ap.add_argument("--infer_stride", type=int, default=25,
                   help="samples between inferences. 25 @ 500Hz = 50ms = 20 predictions/sec. "
                        "This is INDEPENDENT of the training stride in meta.json.")
    ap.add_argument("--class_thresholds", default=None,
                   help="per-class confidence thresholds, e.g. "
                        "'flexion=0.51,extension=0.96'. Defaults were derived from "
                        "replay_buffer.npz with tune_thresholds.py: they equalise "
                        "onset latency across classes. tune_thresholds.py suggests "
                        "flexion=0.39; the default is 0.50 because the "
                        "false-positive headroom it measures comes from cleanly "
                        "recorded held gestures, and live rest is noisier. Raise "
                        "flexion if you see spurious LEFT presses, lower it toward "
                        "0.39 for maximum speed. RE-DERIVE AFTER RETRAINING -- these "
                        "are properties of one model. Any class not listed falls "
                        f"back to --confidence_threshold. Default: "
                        f"'{DEFAULT_CLASS_THRESHOLDS}'.")
    ap.add_argument("--votes", type=int, default=5,
                   help="window vote buffer size (default 5 = 250ms @ 20/sec)")
    ap.add_argument("--votes_needed", type=int, default=4,
                   help="votes required to accept a label (default 4 of 5; "
                        "2-of-3 let 100ms model blips through as real presses)")
    ap.add_argument("--pinch_mode", choices=["position", "velocity"], default="position",
                   help="position: pinch fires whichever zone the arm is IN "
                        "(up/down; nothing at rest). velocity: pinch must coincide "
                        "with actual motion. Default: position.")
    ap.add_argument("--pos_enter_frac", type=float, default=0.60,
                   help="fraction of the calibrated span needed to ENTER up/down")
    ap.add_argument("--pos_exit_frac", type=float, default=0.35,
                   help="fraction to fall back to rest (hysteresis; must be < enter)")
    ap.add_argument("--velocity_frac", type=float, default=0.25,
                   help="movement threshold as a fraction of the calibrated "
                        "up-down range, measured over --movement_window_ms")
    ap.add_argument("--movement_window_ms", type=int, default=250,
                   help="look-back window for measuring accel change (default 250ms)")
    ap.add_argument("--key_backend", choices=["auto","uinput","pynput","xdotool","none"],
                   default="auto",
                   help="how to inject keystrokes. auto = uinput, then pynput, then "
                        "xdotool on Linux; pynput elsewhere. uinput is kernel-level "
                        "and works on X11, Wayland and for raw-evdev readers.")
    ap.add_argument("--press_mode", choices=["tap", "repeat", "hold"], default="tap",
                   help="tap: one gesture = one keystroke (menus, discrete actions). "
                        "repeat: while the gesture is held the key is tapped "
                        "again every --repeat_ms (press, release, press...). "
                        "hold: the key stays DOWN for as long as the gesture is "
                        "held, and lifts when you relax. Use hold for driving/racing "
                        "games -- they read key state per frame, so a 60ms tap gives "
                        "one frame of steering.")
    ap.add_argument("--hold_votes", type=int, default=3,
                   help="votes (out of --votes) needed to KEEP holding a gesture, "
                        "vs --votes_needed to start it. Lower = stickier hold, "
                        "tolerates dropped windows, slower release. Higher = faster "
                        "release, more prone to stutter. Only used in hold mode.")
    ap.add_argument("--key_watchdog_ms", type=int, default=400,
                   help="in hold mode, release everything if no prediction arrives "
                        "for this long (BLE dropout, wedged thread). Prevents a key "
                        "staying down forever.")
    ap.add_argument("--key_hold_ms", type=int, default=60,
                   help="how long to hold each key DOWN (default 60ms). The original "
                        "code held it <1ms, which anything polling key state at "
                        "60fps (16.7ms window) will miss entirely. Raise to 80-100 "
                        "if a game still misses presses.")
    ap.add_argument("--dry_run", action="store_true",
                   help="detect and log presses but do NOT send keystrokes. "
                        "Use this while tuning so stray presses do not hit whatever "
                        "window has focus.")
    ap.add_argument("--repeat_ms", type=int, default=None,
                   help="repeat mode: time between taps while a gesture is held "
                        "(default {DEFAULT_REPEAT_MS}, or the saved setting with --setup/--gui)")
    ap.add_argument("--same_button_ms", type=int, default=500,
                   help="same button cannot repeat within this many ms (default 500)")
    ap.add_argument("--allow_hold_repeat", action="store_true",
                   help="allow a held gesture to auto-repeat at --same_button_ms. "
                        "Off by default: one gesture = one press, and you must "
                        "return to rest before that button fires again.")
    ap.add_argument("--movement_sustain_ms", type=int, default=120,
                   help="how long accel movement must be sustained for up/down (default 120ms)")
    ap.add_argument("--setup", action="store_true",
                   help="show the setup screen first: number of players, keys per "
                        "gesture, accelerometer on/off, calibrate or reuse. "
                        "Settings are saved to --config and override "
                        "--press_mode. This is what launcher option 4 runs.")
    ap.add_argument("--gui", action="store_true",
                   help="used by controller_gui.py: run the saved settings in "
                        "--config with no prompts (bands must already be chosen "
                        "there), print @@json progress events, and stop when "
                        "'stop' is written to stdin.")
    ap.add_argument("--config", default=CONFIG_FILE,
                   help="settings file used by --setup (default: "
                        "controller_config.json next to this script)")
    args = ap.parse_args()

    global GUI_MODE
    GUI_MODE = args.gui
    # Created early so a "stop" from the window during model loading is not lost.
    run_flag = threading.Event()
    run_flag.set()
    if GUI_MODE:
        def stdin_watcher():
            # "stop" (or the window going away, which closes our stdin) ends
            # the run through the normal cleanup path - keys released, bands
            # disconnected - which a hard kill would skip.
            try:
                for line in sys.stdin:
                    if line.strip().lower() in ("stop", "q", "quit"):
                        break
            except Exception:
                pass
            run_flag.clear()
        threading.Thread(target=stdin_watcher, daemon=True).start()

    # ---- what to run: setup screen, or the classic single-player defaults ----
    cfg = None
    repeat_ms = args.repeat_ms
    if GUI_MODE:
        cfg = load_config(args.config)
        press_mode = cfg["press_mode"]
        repeat_ms = repeat_ms or cfg["repeat_ms"]
        dry_run = cfg["dry_run"] or args.dry_run
        players = cfg["player_settings"][:cfg["players"]]
        for i, p in enumerate(players):
            if not p.get("address"):
                raise SystemExit(f"[ERROR] no band chosen for Player {i + 1}. "
                                 "Scan and pick one in the window.")
        if len({p["address"] for p in players}) != len(players):
            raise SystemExit("[ERROR] both players have the same band selected.")
    elif args.setup:
        cfg = load_config(args.config)
        try:
            cfg = run_setup(cfg, args.config)
        except (KeyboardInterrupt, EOFError):
            print("\nCancelled.")
            return
        if cfg is None:
            print("Not started.")
            return
        save_config(cfg, args.config)
        press_mode = cfg["press_mode"]
        repeat_ms = repeat_ms or cfg["repeat_ms"]
        dry_run = cfg["dry_run"] or args.dry_run
        players = cfg["player_settings"][:cfg["players"]]
    else:
        # No --setup: exactly the old behaviour - one band, arrow keys,
        # accelerometer on, calibrate every start.
        press_mode = args.press_mode
        dry_run = args.dry_run
        players = [default_player(0)]

    with open(os.path.join(args.model_dir, "meta.json"), encoding="utf-8") as f:
        meta = json.load(f)

    window_size = meta["window_size"]
    stride = meta["stride"]
    num_channels = meta["num_channels"]
    classes = meta["classes"]
    mean = np.array(meta["scaler_mean"], dtype=np.float32)
    std = np.array(meta["scaler_std"], dtype=np.float32)

    if meta["sampling_rate"] not in SUPPORTED_SAMPLING_RATES:
        raise SystemExit(
            f"[ERROR] meta.json sampling_rate={meta['sampling_rate']} Hz is not supported.\n"
            " NotchFilter/EXGFilter only have coefficients for "
            f"{SUPPORTED_SAMPLING_RATES} Hz. At any other rate the EMG filters "
            "silently emit zeros and every prediction is meaningless while still "
            "looking confident. Retrain at a supported rate, or add coefficients.")
    band_channels = DEFAULT_CHANNELS_PER_DEVICE + 3
    if num_channels != band_channels:
        raise SystemExit(
            f"[ERROR] the model expects {num_channels} channels, but one band gives "
            f"{band_channels} ({DEFAULT_CHANNELS_PER_DEVICE} EMG + 3 accel). Each "
            "player's band is fed to the model on its own, so retrain the model "
            "on single-band recordings.")

    # ---- find the bands and give one to each player ----
    # (the window already scanned and picked them in GUI mode)
    try:
        found = [] if GUI_MODE else scan_bands()
    except Exception as ex:
        raise SystemExit(f"[ERROR] Bluetooth scan failed: {ex}. Is Bluetooth on?")
    if not found and not GUI_MODE:
        raise SystemExit("[ERROR] No NPG-Lite band found. Make sure it is powered "
                         "on, in range, and not connected to another app.")
    try:
        addrs = ([p["address"] for p in players] if GUI_MODE else
                 assign_bands(found, len(players), [p.get("address") for p in players]))
    except (KeyboardInterrupt, EOFError):
        print("\nCancelled.")
        return
    for p, addr in zip(players, addrs):
        p["address"] = addr
    if cfg is not None:
        save_config(cfg, args.config)

    print(f"[LOAD] Loading model from {args.model_dir}...")
    emit("stage", text="Loading model...")
    model = keras.models.load_model(os.path.join(args.model_dir, "model.keras"))
    if not run_flag.is_set():
        print("Stopped before connecting.")
        return

    # Only names the USER typed are hard errors. The built-in defaults are tuned
    # for one particular class set, so a model trained with different classes
    # must not abort startup over a flag that was never passed.
    user_supplied = args.class_thresholds is not None
    class_thresholds = parse_class_thresholds(
        args.class_thresholds if user_supplied else DEFAULT_CLASS_THRESHOLDS,
        classes, args.confidence_threshold, strict=user_supplied)
    pos_exit_frac = args.pos_exit_frac
    if pos_exit_frac >= args.pos_enter_frac:
        print("[WARN] pos_exit_frac >= pos_enter_frac disables hysteresis; clamping.")
        pos_exit_frac = args.pos_enter_frac * 0.6
    repeat_ms = repeat_ms or DEFAULT_REPEAT_MS
    # A repeat faster than the key's own hold time would just be one long press.
    repeat_ms = max(repeat_ms, REPEAT_MS_RANGE[0], args.key_hold_ms + 40)
    hold_votes = max(1, min(args.hold_votes, args.votes_needed))
    if hold_votes != args.hold_votes:
        print(f"[WARN] hold_votes clamped to {hold_votes} "
              f"(must be between 1 and votes_needed={args.votes_needed})")

    armed = threading.Event()
    states = []
    for i, p in enumerate(players):
        state = ControllerState(num_channels, window_size, stride, classes,
                                args.confidence_threshold, label=f"P{i + 1}",
                                run_flag=run_flag)
        state.armed = armed
        state.address = p["address"]
        state.use_accel = p["use_accel"]
        state.calibrate_each_start = p["calibrate"]
        state.keymap = {a: p["keys"].get(a) for a in ACTION_LABELS}
        state.sampling_rate = meta["sampling_rate"]
        state.debounce_time_ms = args.debounce_ms
        state.infer_stride = args.infer_stride
        state.vote_history = deque(maxlen=args.votes)
        state.movement_sustain_s = args.movement_sustain_ms / 1000.0
        state.same_button_ms = args.same_button_ms
        state.class_thresholds = dict(class_thresholds)
        state.velocity_frac = args.velocity_frac
        state.pinch_mode = args.pinch_mode
        state.pos_enter_frac = args.pos_enter_frac
        state.pos_exit_frac = pos_exit_frac
        state.movement_window_s = args.movement_window_ms / 1000.0
        state.require_release = not args.allow_hold_repeat
        if press_mode == "repeat":
            # Repeat = tap mode whose release gate is off: a held gesture
            # re-fires every repeat_ms. Relaxing (gesture -> rest) stops it at
            # once, because the mapping then yields no key.
            state.require_release = False
            state.same_button_ms = repeat_ms
            state.debounce_time_ms = min(args.debounce_ms, repeat_ms)
        state.press_mode = press_mode
        state.hold_votes = hold_votes
        states.append(state)
    multi = len(states) > 1

    latency_ms = 1000.0 * args.infer_stride / meta["sampling_rate"]
    print(f"[CFG] window {window_size} samples "
          f"({1000.0*window_size/meta['sampling_rate']:.0f} ms) | "
          f"inference every {args.infer_stride} samples ({latency_ms:.0f} ms) | "
          f"training stride in meta.json was {stride} -- deliberately NOT reused")

    # ---- keyboard backend ----
    all_keys = sorted({st.keymap[a] for st in states
                       for a in (ACCEL_ACTIONS if st.use_accel else NO_ACCEL_ACTIONS)
                       if st.keymap.get(a)})
    if not all_keys:
        print("[WARN] no gesture is mapped to a key - nothing will be pressed.")
    print(f"[SYS] {describe_session()}")
    hold_s = max(0.0, args.key_hold_ms / 1000.0)
    if dry_run:
        key_backend, backend_notes = NullBackend(hold_s, all_keys), [" (dry run: no keystrokes sent)"]
        key_backend.name = "none (dry run)"
    else:
        key_backend, backend_notes = build_key_backend(args.key_backend, hold_s, all_keys)
    for n in backend_notes:
        print(n)
    print(f"[KBD] key backend: {key_backend.name} | hold {args.key_hold_ms}ms")
    if isinstance(key_backend, NullBackend) and not dry_run:
        print(" No working injection backend. To enable uinput on Linux:")
        print(" sudo modprobe uinput")
        print(" sudo usermod -aG input $USER # then log out and back in")
        print(" echo 'KERNEL==\"uinput\", GROUP=\"input\", MODE=\"0660\", "
              "OPTIONS+=\"static_node=uinput\"' | sudo tee /etc/udev/rules.d/99-uinput.rules")
        print(" sudo udevadm control --reload-rules && sudo udevadm trigger")

    # Bounded queue: a tap now blocks for key_hold_ms, so it must not run on the
    # model thread. Dropping a stale keystroke beats building a backlog.
    key_queue = queue.Queue(maxsize=4 * len(states))

    def make_button_callback(st):
        def on_button_press(button):
            """Runs on the model thread. Must never block -- just enqueue."""
            try:
                key_queue.put_nowait((st, button))
            except queue.Full:
                st.dropped_keys += 1
        return on_button_press

    for st in states:
        st.set_button_callback(make_button_callback(st))

    key_thread = threading.Thread(
        target=key_thread_main,
        args=(states, key_backend, key_queue, press_mode,
              args.key_watchdog_ms / 1000.0),
        daemon=True)
    key_thread.start()

    # Start BLE thread (connects every player's band)
    ble_thread = threading.Thread(target=ble_thread_main, args=(states,), daemon=True)
    ble_thread.start()

    # Build traced predictor (compiles the graph now, so the first gesture
    # is not slowed down by tracing). One model, shared by every player.
    print("[INIT] Tracing inference graph...")
    predictor = FastPredictor(model, mean, std, window_size, num_channels)
    print("[OK] Inference graph ready")

    for st in states:
        threading.Thread(target=model_thread_main,
                         args=(st, predictor, args.confidence_threshold, args.votes_needed),
                         daemon=True).start()

    print("\n" + "="*60)
    print("[GAME] GESTURE CONTROLLER" + (f" - {len(states)} PLAYERS" if multi else ""))
    print("="*60)
    for st in states:
        print(f"\n{st.label} controls" + (f" (band {st.address})" if multi else "") + ":")
        for a in (ACCEL_ACTIONS if st.use_accel else NO_ACCEL_ACTIONS):
            print(f"  {ACTION_LABELS[a]:28s} -> {_key_text(st.keymap.get(a))}")
        if st.use_accel and args.pinch_mode == "position":
            print(f"  {'Arm at REST + pinch':28s} -> nothing")
        elif st.use_accel:
            print("  (velocity mode: the pinch must happen WHILE moving up/down)")
    print()
    if press_mode == "hold":
        print("[CAR] " + "="*56)
        print("[CAR] PRESS MODE: HOLD -- key stays DOWN while the gesture is held")
        print(f"[CAR] enter {args.votes_needed}/{args.votes} votes | keep {hold_votes}/{args.votes} | "
              f"watchdog {args.key_watchdog_ms}ms")
        print("[CAR] " + "="*56)
    elif press_mode == "repeat":
        print("[TIME] " + "="*56)
        print(f"[TIME] PRESS MODE: REPEAT -- held gesture = a {args.key_hold_ms}ms "
              f"keystroke every {repeat_ms}ms until you relax")
        print("[TIME] " + "="*56)
    else:
        print("[TIME] " + "="*56)
        print(f"[TIME] PRESS MODE: TAP -- one gesture = one {args.key_hold_ms}ms keystroke")
        print(f"[TIME] debounce {args.debounce_ms}ms | same button {args.same_button_ms}ms")
        print("[TIME] For a driving/racing game you want: HOLD mode")
        print("[TIME] " + "="*56)
    print(f"[KEY] vote {args.votes_needed}-of-{args.votes} | thresholds: "
          + " ".join(f"{c}={class_thresholds[c]:.2f}" for c in classes))
    print("\n" + "="*60 + "\n")

    try:
        if prepare_players(states, cfg, args.config):
            armed.set()
            emit("ready")
            emit("stage", text="Running - gesture control is ON")
            print("\n[GAME] " + ("All players ready" if multi else "Ready")
                  + " - gesture control is ON.")
            if any(st.use_accel for st in states) and args.pinch_mode == "position":
                print("[NOTE] Hold the arm UP or DOWN, then PINCH. Pinching at REST "
                      "does nothing.")
            print("\nPress Ctrl+C to stop\n")
            status_loop(states, press_mode)
    except KeyboardInterrupt:
        pass
    finally:
        run_flag.clear()
        print("\n\n[STOP] Stopping...")
        # The key thread is a daemon, so its finally: block is NOT guaranteed to
        # run at interpreter exit. Join it, then lift every key anyway -- a key
        # left down after Ctrl+C would keep driving the car.
        try:
            key_thread.join(timeout=1.5)
        except Exception:
            pass
        release_all(key_backend)
        # Same reasoning for the BLE thread: clearing the flag only ASKS it to
        # stop. Its teardown (STOP write, stop_notify, GATT disconnect) is
        # async and takes hundreds of ms, and as a daemon it gets killed the
        # instant main() returns - so without this join the board never receives
        # its STOP, keeps streaming into a dead link, and stays "connected"
        # until its own supervision timeout expires.
        print("[BLE] Disconnecting band(s)...")
        ble_thread.join(timeout=BLE_SHUTDOWN_TIMEOUT_S * len(states))
        if ble_thread.is_alive():
            print("[WARN] band(s) did not disconnect cleanly. If the next run "
                  "cannot find one, power-cycle it.")
        print("Done.")


def prepare_players(states, cfg, cfg_path):
    """Wait for data, then calibrate (or load a saved calibration for) each
    player in turn. Returns False if the run should stop."""
    run = states[0]
    multi = len(states) > 1

    # Connecting can take a while per band; the BLE thread has its own timeouts.
    while run.running and any(st.status_msg != "streaming" for st in states):
        time.sleep(0.1)
    if not run.running:
        return False

    need_accel = [st for st in states if st.use_accel]
    waiting_since = time.time()
    while run.running and any(st.current_accel_y == 0 for st in need_accel):
        waited = time.time() - waiting_since
        if waited > ACCEL_WAIT_TIMEOUT_S:
            missing = [st.label for st in need_accel if st.current_accel_y == 0]
            # The BLE thread treats a missing IMU characteristic as non-fatal
            # (it warns and keeps streaming EMG), so without this timeout the
            # loop printed "Waiting..." forever and the only way out was Ctrl+C.
            print(f"\r\033[K[ERROR] No accelerometer data from {', '.join(missing)} "
                  f"after {ACCEL_WAIT_TIMEOUT_S:.0f}s.")
            print(" Up/Down need the IMU, and calibration cannot start "
                  "without it. Check that:")
            print("  - the band is powered on and the firmware exposes the "
                  "IMU characteristic")
            print("  - the earlier '(warning) IMU characteristic not "
                  "available' line did not appear above")
            print(" Or turn the accelerometer OFF for that player in the setup "
                  "screen (pinch then becomes one key).")
            emit("error", msg=f"No accelerometer data from {', '.join(missing)}. "
                 "Turn the accelerometer off for that player, or check the band.")
            run.running = False
            return False
        if GUI_MODE:
            emit("stage", text="Waiting for accelerometer data "
                 f"({ACCEL_WAIT_TIMEOUT_S - waited:.0f}s)...")
        else:
            print(f"\r[WAIT] Waiting for accelerometer data... "
                  f"({ACCEL_WAIT_TIMEOUT_S - waited:.0f}s)", end="", flush=True)
        time.sleep(0.25)
    if not run.running:
        return False

    for i, st in enumerate(states):
        if not st.use_accel:
            st.calibrated = True
            print(f"[OK] {st.label}: accelerometer off - no calibration needed.")
            continue
        saved = cfg["calibrations"].get(st.address) if cfg else None
        if not getattr(st, "calibrate_each_start", True):
            if saved:
                st.apply_calibration(saved["up"], saved["down"], saved["rest"],
                                     source="saved")
                continue
            print(f"\n[NOTE] {st.label}: no saved calibration for this band yet - "
                  "calibrating now (it will be reused next time).")
        if multi:
            other = "PLAYER 2" if i == 0 else "PLAYER 1"
            print(f"\n>>> PLAYER {i + 1}: your turn to calibrate. "
                  f"{other}: keep your arm still.")
        emit("stage", text=f"Calibrating {st.label}"
             + (f" - {'PLAYER 2' if i == 0 else 'PLAYER 1'} keep still" if multi else ""))
        st.start_calibration_sequence()
        while run.running and not st.calibrated:
            if not st.calibrating:          # incomplete for some reason: redo
                st.start_calibration_sequence()
            st.collect_calibration_sample()
            time.sleep(0.05)
        if not st.calibrated:
            return False
        emit("cal_done", player=st.label)
        if cfg is not None and st.calib_values:
            cfg["calibrations"][st.address] = dict(
                st.calib_values, saved_at=time.strftime("%Y-%m-%d %H:%M"))
            save_config(cfg, cfg_path)
    return run.running


def describe_action(st):
    """What the current gesture is doing right now, for the status line."""
    g = st.pred_class
    key = st.map_gesture_to_button(g, None)
    if key:
        where = f" @ {st.pos_state.upper()}" if g == "pinch" and st.use_accel else ""
        return f"{g.upper()}{where} -> {key.upper()}"
    if g == "pinch" and st.use_accel:
        if st.pinch_mode == "position":
            return "PINCH @ REST (no key)"
        return "PINCH (move for key)"
    if g != "rest":
        return f"{g.upper()} (no key set)"
    if st.use_accel and st.pinch_mode == "position" and st.pos_state != "rest":
        return f"arm {st.pos_state.upper()} (pinch to fire)"
    movement = st.get_movement() if st.use_accel else None
    if st.use_accel and st.pinch_mode != "position" and movement:
        return f"Moving {movement.upper()} (need pinch)"
    return "Idle"


def status_text(st, press_mode, compact):
    held_now = st.held_button   # read once: the key thread may clear it
    if compact:
        parts = [f"{st.label} {st.pred_class.upper():9s} p={st.top_prob:.2f}"]
        if st.use_accel:
            parts.append(f"pos:{st.pos_state.upper():5s}")
        parts.append(describe_action(st))
        if press_mode == "hold" and held_now:
            parts.append(f"[{held_now.upper()}]")
        return " ".join(parts)

    debounce_remaining = max(0, st.debounce_time_ms
                             - (time.time() * 1000 - st.last_gesture_time))
    parts = [
        {"hold": "HOLD", "repeat": "RPT "}.get(press_mode, "TAP "),
        f"{st.pred_class.upper():9s}",
        f"raw:{st.raw_class[:4]:4s}",
        f"p={st.top_prob:.2f}/{st.active_thr:.2f}",
        f"{st.infer_ms:4.0f}ms",
    ]
    if st.use_accel:
        with st.accel_lock:
            accel_val = st.current_accel_y
        parts += [f"acc:{accel_val:8.0f}",
                  f"pos:{st.pos_state.upper():5s}",
                  f"v:{st.pos_value:+7.0f}"]
    parts.append(f"key:{st.key_ms:4.0f}ms")
    if press_mode == "hold":
        parts.append(f"DOWN HOLDING {held_now.upper()}" if held_now else "---- no key")
    elif press_mode == "tap" and st.blocked_button:
        parts.append(f"[HELD] held:{st.blocked_button} (release to re-fire)")
    if debounce_remaining > 0 and press_mode == "tap":  # repeat: always counting
        parts.append(f"[TIME] Debounce: {debounce_remaining/1000:.1f}s")
    parts.append(describe_action(st))
    return " | ".join(parts)


def status_loop(states, press_mode):
    run = states[0]
    compact = len(states) > 1
    drift_warned = {st.label: 0.0 for st in states}
    while run.running:
        now = time.time()
        for st in states:
            # posture drift: calibrated rest no longer matches how the arm is
            # actually held, which is exactly what silently armed DOWN before.
            if (st.use_accel and st.nonrest_since is not None
                    and now - st.nonrest_since > 8.0
                    and now - drift_warned[st.label] > 20.0):
                drift_warned[st.label] = now
                print(f"\r\033[K[WARN] {st.label}: arm has read "
                      f"{st.pos_state.upper()} for 8s+ without returning to REST. "
                      f"Calibrated rest is {st.rest_mean:.0f}, you are at "
                      f"{st.accel_smooth:.0f}. Pinch will fire "
                      f"{st.pos_state.upper()} while idle -- recalibrate.")
        if GUI_MODE:
            emit("status", players=[{
                "label": st.label,
                "gesture": st.pred_class,
                "p": round(float(st.top_prob), 3),
                "thr": round(float(st.active_thr), 3),
                "pos": st.pos_state if st.use_accel else None,
                "action": describe_action(st),
                "held": st.held_button,
                "infer_ms": round(float(st.infer_ms), 1),
            } for st in states])
            time.sleep(0.1)
            continue
        line = " || ".join(status_text(st, press_mode, compact) for st in states)
        # \033[K clears to end of line. Without it, a shorter line leaves
        # the tail of the previous longer one behind.
        print(f"\r{line}\033[K", end="", flush=True)
        time.sleep(0.05)


if __name__ == "__main__":
    main()
