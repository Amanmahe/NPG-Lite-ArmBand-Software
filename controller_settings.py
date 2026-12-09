"""
controller_settings.py
----------------------
Settings shared by gesture_controller.py and the Qt window controller_gui.py:
the keys a gesture can press, the saved settings file (controller_config.json)
and band-name matching. Deliberately free of TensorFlow / bleak imports so the
window opens instantly.
"""

import json
import os

DEVICE_NAME_PREFIX = "NPG-Lite-band"


def device_name_matches(name):
    """True if `name` is one of our bands.

    Matched case-insensitively on purpose: the firmware advertises
    'NPG-Lite-band-3CH:...' (lowercase b) and casing has flipped between
    firmware builds, which is what silently produced "no devices found" in the
    other scripts.

    The prefix still ends at '-band' deliberately: it must NOT match other
    NPG-Lite boards such as 'NPG-Lite-6CH:...', because
    DEFAULT_CHANNELS_PER_DEVICE in gesture_controller.py is hardcoded to the band's channel count
    rather than parsed from the advertised name.
    """
    return bool(name) and name.lower().startswith(DEVICE_NAME_PREFIX.lower())

# Keys a gesture can be mapped to.
# canonical name -> (uinput ecode name, pynput Key attribute or None for a plain
# character, xdotool keysym)
KEY_TABLE = {
    "left": ("KEY_LEFT", "left", "Left"),
    "right": ("KEY_RIGHT", "right", "Right"),
    "up": ("KEY_UP", "up", "Up"),
    "down": ("KEY_DOWN", "down", "Down"),
    "space": ("KEY_SPACE", "space", "space"),
    "enter": ("KEY_ENTER", "enter", "Return"),
    "tab": ("KEY_TAB", "tab", "Tab"),
    "esc": ("KEY_ESC", "esc", "Escape"),
    "backspace": ("KEY_BACKSPACE", "backspace", "BackSpace"),
    "shift": ("KEY_LEFTSHIFT", "shift", "shift"),
    "ctrl": ("KEY_LEFTCTRL", "ctrl", "ctrl"),
    "alt": ("KEY_LEFTALT", "alt", "alt"),
    "pageup": ("KEY_PAGEUP", "page_up", "Prior"),
    "pagedown": ("KEY_PAGEDOWN", "page_down", "Next"),
    "home": ("KEY_HOME", "home", "Home"),
    "end": ("KEY_END", "end", "End"),
}
for _i in range(1, 13):
    KEY_TABLE[f"f{_i}"] = (f"KEY_F{_i}", f"f{_i}", f"F{_i}")
for _c in "abcdefghijklmnopqrstuvwxyz0123456789":
    KEY_TABLE[_c] = (f"KEY_{_c.upper()}", None, _c)

KEY_ALIASES = {"return": "enter", "escape": "esc", "control": "ctrl",
               "spacebar": "space", "pgup": "pageup", "pgdn": "pagedown",
               "arrowleft": "left", "arrowright": "right",
               "arrowup": "up", "arrowdown": "down"}

# Typing one of these for a gesture turns it off.
NO_KEY_WORDS = ("none", "off", "-", "disable", "disabled")

KEY_HELP = ("left right up down, a-z, 0-9, space enter tab esc backspace "
            "shift ctrl alt pageup pagedown home end f1-f12, or 'none'")


def normalize_key(text):
    """User text -> canonical key name, or None for "no key".
    Raises ValueError for anything we cannot press."""
    k = str(text).strip().lower().replace(" ", "")
    if k in NO_KEY_WORDS:
        return None
    k = KEY_ALIASES.get(k, k)
    if k not in KEY_TABLE:
        raise ValueError(f"unknown key '{text}'")
    return k


DEFAULT_KEYMAP = {"flexion": "left", "extension": "right",
                  "pinch_up": "down", "pinch_down": "up", "pinch": "space"}


CONFIG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                           "controller_config.json")
MAX_PLAYERS = 2

# tap    : one gesture = one key press
# repeat : while the gesture is held the key is tapped again every repeat_ms
# hold   : key stays down while the gesture is held
PRESS_MODES = ("tap", "repeat", "hold")
DEFAULT_REPEAT_MS = 250
REPEAT_MS_RANGE = (100, 2000)

# action -> label shown on the setup screen
ACTION_LABELS = {
    "flexion": "Flexion  (curl wrist in)",
    "extension": "Extension (bend wrist back)",
    "pinch_up": "Arm UP   + pinch",
    "pinch_down": "Arm DOWN + pinch",
    "pinch": "Pinch",
}
ACCEL_ACTIONS = ("flexion", "extension", "pinch_up", "pinch_down")
NO_ACCEL_ACTIONS = ("flexion", "extension", "pinch")

# Player 2 defaults to WASD-style keys so two players never collide out of the box.
DEFAULT_PLAYER_KEYS = [
    dict(DEFAULT_KEYMAP),
    {"flexion": "a", "extension": "d", "pinch_up": "s", "pinch_down": "w",
     "pinch": "f"},
]


def default_player(i):
    return {"use_accel": True, "calibrate": True,
            "keys": dict(DEFAULT_PLAYER_KEYS[i]), "address": None}


def default_config():
    return {"players": 1, "press_mode": "tap", "repeat_ms": DEFAULT_REPEAT_MS,
            "dry_run": False,
            "player_settings": [default_player(i) for i in range(MAX_PLAYERS)],
            "calibrations": {}}


def load_config(path):
    """Saved settings merged over defaults. A missing, corrupt or hand-edited
    file never stops the controller - bad values just fall back to defaults."""
    cfg = default_config()
    if not os.path.exists(path):
        return cfg
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except Exception as ex:
        print(f"[WARN] could not read {os.path.basename(path)} ({ex}); using defaults.")
        return cfg
    if raw.get("players") in (1, 2):
        cfg["players"] = raw["players"]
    if raw.get("press_mode") in PRESS_MODES:
        cfg["press_mode"] = raw["press_mode"]
    rm = raw.get("repeat_ms")
    if isinstance(rm, (int, float)) and not isinstance(rm, bool):
        cfg["repeat_ms"] = int(min(max(rm, REPEAT_MS_RANGE[0]), REPEAT_MS_RANGE[1]))
    cfg["dry_run"] = bool(raw.get("dry_run", False))
    for i, p in enumerate((raw.get("player_settings") or [])[:MAX_PLAYERS]):
        if not isinstance(p, dict):
            continue
        dst = cfg["player_settings"][i]
        dst["use_accel"] = bool(p.get("use_accel", dst["use_accel"]))
        dst["calibrate"] = bool(p.get("calibrate", dst["calibrate"]))
        if isinstance(p.get("address"), str):
            dst["address"] = p["address"]
        for action, key in (p.get("keys") or {}).items():
            if action in ACTION_LABELS:
                try:
                    dst["keys"][action] = normalize_key(key) if key else None
                except ValueError:
                    pass
    cal = raw.get("calibrations")
    if isinstance(cal, dict):
        for addr, v in cal.items():
            if isinstance(v, dict) and all(isinstance(v.get(k), (int, float))
                                           for k in ("up", "down", "rest")):
                cfg["calibrations"][addr] = v
    return cfg


def save_config(cfg, path):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
        os.replace(tmp, path)   # never leave a half-written file behind
    except Exception as ex:
        print(f"[WARN] could not save settings to {path}: {ex}")


def _key_text(k):
    return k.upper() if k else "(nothing)"


def player_actions(p):
    return ACCEL_ACTIONS if p["use_accel"] else NO_ACCEL_ACTIONS


def key_conflicts(cfg):
    """Keys both players would press - in a 2-player game that is usually a typo."""
    if cfg["players"] < 2:
        return set()
    used = []
    for p in cfg["player_settings"][:2]:
        used.append({p["keys"][a] for a in player_actions(p) if p["keys"].get(a)})
    return used[0] & used[1]
