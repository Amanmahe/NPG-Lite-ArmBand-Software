"""
bridge.py - local helper for the NPG-Lite ArmBand web app (Next.js)
====================================================================
A web page can't press keys in other programs and can't send Wi-Fi (UDP)
packets to the drone. This small program runs on YOUR computer and does
exactly those two things for the web app, over a local WebSocket:

  * Real key presses (any app / game) - like gesture_controller.py
  * FLOW-UFO drone control           - same protocol and safety logic as
                                       drone_key_control.py (copied below)

Run:   python bridge.py                 (the web app finds it by itself)
       python bridge.py --keys log      (print keys instead of pressing them)
Flags: --port 8770, --allow-origin https://your-site.netlify.app (if hosted),
       --land-on-disconnect (land the drone if the web page goes away)

Only accepts connections from this computer (127.0.0.1) and, by default, only
from web pages served on localhost plus the websites listed in config.json
next to this file ({"allow_origins": ["https://your-site"]}). The website's
"Download helper" button writes that file for you. Ctrl+C lands the drone.

Install once:  pip install websockets pynput      (Linux also: evdev)
"""

import argparse
import asyncio
import json
import os
import socket
import sys
import time
from urllib.parse import urlparse

VERSION = "1.1"
HERE = os.path.dirname(os.path.abspath(__file__))

# ============================================================================
# Drone protocol + flight logic: copied verbatim from drone_key_control.py
# ============================================================================
DRONE_IP = "192.168.1.1"
DRONE_PORT = 7099
LOCAL_PORT = 8890
FRAME_S = 0.050                 # control frame + heartbeat every 50 ms

CMD_NONE, CMD_TAKEOFF, CMD_EMERGENCY, CMD_CALIBRATE, CMD_LAND = 0x00, 0x01, 0x02, 0x04, 0x10
CMD_NAMES = {CMD_TAKEOFF: "take off", CMD_EMERGENCY: "EMERGENCY STOP",
             CMD_CALIBRATE: "calibrate", CMD_LAND: "land"}
COMMAND_FRAMES = 10             # 500 ms
CALIBRATE_FRAMES = 40           # 2 s
EMERGENCY_FRAMES = 10

NEUTRAL = 128
TURN = 192                      # half deflection; full rotates too fast
SPEEDS = (50, 75, 100)

CALIBRATE_SETTLE_S = 3.0        # no takeoff until this long after a calibrate
TAKEOFF_COOLDOWN_S = 5.0        # after a land or a cleared stop
EMERGENCY_CLEAR_LOCK_S = 2.0
UP_SPEED = 20                   # % of full stick for Up; 50 climbed too fast
MOVE_STEP_S = 0.5               # shortest move from one arrow press (a quick tap)
MOVE_KEYS = ("up", "down", "right", "left")

COMPACT_CODES = {5, 9, 12, 19, 20, 21, 23, 24, 31, 45, 51, 63, 64, 65, 66, 67, 72}


def family_from_status(b):
    """'compact', 'classic' or None, from the drone's 11-byte status reply."""
    if len(b) != 11:
        return None
    if b[0] in COMPACT_CODES:
        return "compact"
    if b[0] == 85 or 90 <= b[0] <= 101 or b[0] == 103:
        return "classic"
    return None


def wire_flags(family, cmd):
    if family != "compact":
        return CMD_TAKEOFF if cmd == CMD_LAND else cmd   # classic: land = takeoff toggle
    return {CMD_TAKEOFF: 0x01, CMD_LAND: 0x02, CMD_EMERGENCY: 0x04,
            CMD_CALIBRATE: 0x80}.get(cmd, 0x00)


def encode_frame(family, roll, pitch, throttle, yaw, cmd):
    """Classic (21 bytes): 03 66 14 r p t y flags 02 00x10 xor 99.
    Compact (9 bytes):  03 66 r p t y flags xor 99."""
    compact = family == "compact"
    body = [roll, pitch, throttle, yaw, wire_flags(family, cmd)]
    if not compact:
        body += [0x02] + [0x00] * 10
    x = 0
    for v in body:
        x ^= v
    head = [0x03, 0x66] if compact else [0x03, 0x66, 0x14]
    return bytes(head + body + [x, 0x99])


def speed_stick(direction, percent):
    return max(1, min(255, NEUTRAL + direction * ((127 * percent + 50) // 100)))


# ----------------------------------------------------------------------------
# Flight logic. Pure: keys + time in, one frame out. No sockets, no keyboard.
# ----------------------------------------------------------------------------
class Flight:
    def __init__(self, step_s=MOVE_STEP_S, up_speed=UP_SPEED):
        self.step_s = step_s
        self.up_speed = up_speed
        self.step_move = None       # move of the current step: 'up', 'down', 'right', 'left'
        self.step_left = 0          # frames left in the current step
        self.family = None          # set by the first status reply
        self.answered = False
        self.flying = False         # the drone reports no state: this is what we told it
        self.stopped = False
        self.stop_time = 0.0
        self.cmd = CMD_NONE
        self.cmd_left = 0
        self.cal_done = False
        self.cal_end = 0.0
        self.cooldown_until = 0.0
        self.speed = 0              # index into SPEEDS
        self.move = "hover"         # last move, logged when it changes
        self.ready_logged = False
        self.messages = []

    def say(self, msg):
        self.messages.append(msg)

    def _send_cmd(self, cmd):
        if self.cmd != CMD_NONE:
            return False
        self.cmd = cmd
        self.cmd_left = CALIBRATE_FRAMES if cmd == CMD_CALIBRATE else COMMAND_FRAMES
        self.say(f"[CMD]  {CMD_NAMES[cmd].upper()} command sent: flags 0x{wire_flags(self.family, cmd):02X}"
                 f" ({self.family or 'classic'}) for {self.cmd_left} frames")
        return True

    def drone_answered(self, family):
        if self.family is None:
            self.family = family
            self.say(f"[LINK] drone answered: {family} frames")
        if not self.answered:
            self.answered = True
            self.calibrate("on connect")

    # --- one-shot actions ---
    def calibrate(self, why):
        if self.flying or self.stopped or not self.answered:
            self.say("[REFUSED] calibrate: must be landed, no stop, drone answering")
            return False
        if not self._send_cmd(CMD_CALIBRATE):
            return False
        self.cal_done = False
        self.say(f"[INFO] calibrating ({why}): keep the drone still")
        return True

    def takeoff(self, now):
        why = None
        if self.stopped:
            why = "emergency stop is on (R clears it)"
        elif self.flying:
            why = "already flying"
        elif not self.answered:
            why = "drone not answering yet (on its Wi-Fi?)"
        elif self.cmd == CMD_CALIBRATE or (self.cal_done and now - self.cal_end < CALIBRATE_SETTLE_S):
            why = "calibrating, wait a moment"
        elif not self.cal_done:
            why = "calibrate first (C, drone level and still)"
        elif now < self.cooldown_until:
            why = f"cooldown {self.cooldown_until - now:.0f} s"
        elif not self._send_cmd(CMD_TAKEOFF):
            why = "busy, try again"
        if why:
            self.say(f"[REFUSED] take off: {why}")
            return False
        return True

    def land(self, now):
        if not self.flying:   # on classic a land is the takeoff toggle: never send it landed
            return False
        if not self._send_cmd(CMD_LAND):
            return False
        self.flying = False
        self.cooldown_until = now + TAKEOFF_COOLDOWN_S
        return True

    def emergency(self, now):
        self.cmd, self.cmd_left = CMD_EMERGENCY, EMERGENCY_FRAMES
        self.say(f"[CMD]  EMERGENCY STOP command sent: flags 0x{wire_flags(self.family, CMD_EMERGENCY):02X}"
                 f" for {EMERGENCY_FRAMES} frames. Motors off. R clears it.")
        self.stopped = True
        self.stop_time = now
        self.flying = False

    def clear_stop(self, now):
        if not self.stopped:
            return
        if now - self.stop_time < EMERGENCY_CLEAR_LOCK_S:
            self.say("[REFUSED] clear stop: it just happened, press R again in a moment")
            return
        self.stopped = False
        self.cooldown_until = now + TAKEOFF_COOLDOWN_S
        self.say("[INFO] emergency stop cleared - take off allowed in 5 s")

    # --- called every 50 ms ---
    def frame(self, keys, presses, now):
        """keys: names held now. presses: names newly pressed since last frame.
        Returns the control frame bytes."""
        if "esc" in presses:
            self.emergency(now)
        if "r" in presses:
            self.clear_stop(now)
        for i, k in enumerate(("1", "2", "3")):
            if k in presses:
                self.speed = i
                self.say(f"[INFO] speed {SPEEDS[i]} %")
        if "c" in presses:
            self.calibrate("key")
        if "l" in presses and not self.land(now):
            self.say("[REFUSED] land: " + ("not flying" if not self.flying else "busy, press L again"))
        if "t" in presses:
            if self.flying:
                self.say("[INFO] T ignored: already flying (T only takes off; Up arrow climbs)")
            else:
                self.takeoff(now)

        for k in MOVE_KEYS:
            if k in presses:
                if self.flying and not self.stopped:
                    self.step_move = k
                    self.step_left = max(1, round(self.step_s / FRAME_S))
                    self.move = None   # log this step even if it repeats the last one
                else:
                    self.say(f"[INFO] {k.upper()} ignored: not flying")
        if self.step_move in keys and self.step_left < 1:
            self.step_left = 1          # still held: keep the same move going
        if self.step_left <= 0 or not self.flying or self.stopped:
            self.step_move = None

        ready = (self.answered and self.cal_done and not self.flying and not self.stopped
                 and self.cmd == CMD_NONE and now - self.cal_end >= CALIBRATE_SETTLE_S
                 and now >= self.cooldown_until)
        if ready and not self.ready_logged:
            self.say("[READY] press T to take off")
        self.ready_logged = ready

        roll = pitch = throttle = yaw = NEUTRAL
        move = "hover"
        if self.flying and self.cmd == CMD_NONE and not self.stopped:
            pct = SPEEDS[self.speed]
            m = self.step_move
            if m == "up":
                throttle = speed_stick(1, self.up_speed)
                move = f"UP {self.up_speed}% (throttle {throttle})"
            elif m == "down":
                throttle = speed_stick(-1, pct)
                move = f"DOWN {pct}% (throttle {throttle})"
            elif m == "right":
                pitch = speed_stick(1, pct)
                move = f"FORWARD {pct}% (pitch {pitch})"
            elif m == "left":
                yaw = TURN
                move = f"ROTATE (yaw {yaw})"
            if move != "hover":
                self.step_left -= 1
        if move != self.move:
            self.move = move
            self.say(f"[MOVE] {move}" if move != "hover" else "[MOVE] stop - sticks neutral, hovering")

        cmd = self.cmd
        if cmd == CMD_TAKEOFF:
            self.flying = True   # flying from the first takeoff frame
        out = encode_frame(self.family, roll, pitch, throttle, yaw, cmd)
        if self.cmd != CMD_NONE:
            self.cmd_left -= 1
            if self.cmd_left <= 0:
                done = {CMD_TAKEOFF: "drone should be flying now", CMD_LAND: "drone should be down now",
                        CMD_EMERGENCY: "motors should be off",
                        CMD_CALIBRATE: "take off allowed in 3 s"}.get(self.cmd, "")
                self.say(f"[CMD]  {CMD_NAMES[self.cmd].upper()} finished - {done}")
                if self.cmd == CMD_CALIBRATE:
                    self.cal_done, self.cal_end = True, now
                self.cmd = CMD_NONE
        return out

    def describe(self, keys, now):
        if self.stopped:
            state = "STOPPED"
        elif self.flying:
            state = "FLYING"
        else:
            state = "LANDED"
        if self.cmd == CMD_CALIBRATE or (self.cal_done and now - self.cal_end < CALIBRATE_SETTLE_S):
            cal = "calibrating"
        else:
            cal = "ok" if self.cal_done else "needed"
        held = "+".join(sorted(k for k in keys if k in ("t", "up", "down", "left", "right"))) or "-"
        return (f"{state:7s} | drone:{'answered' if self.answered else 'no answer'}"
                f"{' ' + self.family if self.family else ''} | cal:{cal} | "
                f"speed:{SPEEDS[self.speed]}% | keys:{held}")


# ============================================================================
# Real key presses
# ============================================================================
class KeyInjector:
    """Presses/releases OS keys. Web key names (KeyboardEvent.key) in.
    Backends: uinput (Linux, works on Wayland + evdev games), pynput
    (Windows / macOS / Linux X11), log (prints only)."""

    WEB_SPECIAL = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " ", "Enter", "Escape", "Tab",
                   "Backspace", "Shift", "Control", "Alt", "PageUp", "PageDown", "Home", "End"] + \
                  [f"F{i}" for i in range(1, 13)]

    def __init__(self, backend="auto"):
        self.held = set()
        self.backend = "none"
        self.error = ""
        order = {"auto": (["uinput", "pynput"] if sys.platform.startswith("linux") else ["pynput"]),
                 "uinput": ["uinput"], "pynput": ["pynput"], "log": ["log"], "none": []}[backend]
        errors = []
        for b in order:
            try:
                getattr(self, f"_init_{b}")()
                self.backend = b
                break
            except Exception as e:  # try the next backend
                errors.append(f"{b}: {e}")
        if self.backend == "none":
            self.error = "; ".join(errors) or "disabled"

    # ---- log ----
    def _init_log(self):
        self._down = lambda k: print(f"[KEYS] down {k!r}", flush=True)
        self._up = lambda k: print(f"[KEYS] up   {k!r}", flush=True)
        self.valid = lambda k: k in self.WEB_SPECIAL or len(k) == 1

    # ---- pynput ----
    def _init_pynput(self):
        from pynput.keyboard import Controller, Key
        ctl = Controller()
        special = {
            "ArrowLeft": Key.left, "ArrowRight": Key.right, "ArrowUp": Key.up, "ArrowDown": Key.down,
            " ": Key.space, "Enter": Key.enter, "Escape": Key.esc, "Tab": Key.tab,
            "Backspace": Key.backspace, "Shift": Key.shift, "Control": Key.ctrl, "Alt": Key.alt,
            "PageUp": Key.page_up, "PageDown": Key.page_down, "Home": Key.home, "End": Key.end,
        }
        for i in range(1, 13):
            special[f"F{i}"] = getattr(Key, f"f{i}")

        def conv(k):
            if k in special:
                return special[k]
            if len(k) == 1:
                return k.lower()
            raise KeyError(k)
        self._down = lambda k: ctl.press(conv(k))
        self._up = lambda k: ctl.release(conv(k))
        self.valid = lambda k: k in special or len(k) == 1

    # ---- uinput (Linux) ----
    def _init_uinput(self):
        from evdev import UInput, ecodes as e
        codes = {
            "ArrowLeft": e.KEY_LEFT, "ArrowRight": e.KEY_RIGHT, "ArrowUp": e.KEY_UP, "ArrowDown": e.KEY_DOWN,
            " ": e.KEY_SPACE, "Enter": e.KEY_ENTER, "Escape": e.KEY_ESC, "Tab": e.KEY_TAB,
            "Backspace": e.KEY_BACKSPACE, "Shift": e.KEY_LEFTSHIFT, "Control": e.KEY_LEFTCTRL,
            "Alt": e.KEY_LEFTALT, "PageUp": e.KEY_PAGEUP, "PageDown": e.KEY_PAGEDOWN,
            "Home": e.KEY_HOME, "End": e.KEY_END,
        }
        for i in range(1, 13):
            codes[f"F{i}"] = getattr(e, f"KEY_F{i}")
        for c in "abcdefghijklmnopqrstuvwxyz":
            codes[c] = getattr(e, f"KEY_{c.upper()}")
        for c in "0123456789":
            codes[c] = getattr(e, f"KEY_{c}")
        ui = UInput({e.EV_KEY: list(codes.values())}, name="npg-armband-bridge")
        self._ui = ui

        def send(k, v):
            ui.write(e.EV_KEY, codes[k if k in codes else k.lower()], v)
            ui.syn()
        self._down = lambda k: send(k, 1)
        self._up = lambda k: send(k, 0)
        self.valid = lambda k: k in codes or k.lower() in codes

    # ---- public ----
    def down(self, k):
        if self.backend == "none" or not self.valid(k):
            return False
        self._down(k)
        self.held.add(k)
        return True

    def up(self, k):
        if self.backend == "none" or not self.valid(k):
            return False
        self._up(k)
        self.held.discard(k)
        return True

    def release_all(self):
        for k in list(self.held):
            try:
                self.up(k)
            except Exception:
                pass
        self.held.clear()


# ============================================================================
# Drone link: Flight logic + UDP, driven by key events from the web app
# ============================================================================
DRONE_KEYS = {"t", "l", "c", "r", "1", "2", "3", "up", "down", "left", "right", "esc"}


class DroneLink:
    def __init__(self, ip, port, dry_run, up_speed, step, log, status):
        self.ip, self.port, self.dry_run = ip, port, dry_run
        self.log, self.status_cb = log, status
        self.f = Flight(step_s=max(0.05, step), up_speed=max(5, min(100, up_speed)))
        self.held, self.presses = set(), set()
        self.running = False
        self.frames = 0
        self.link = ""
        self.task = None
        self.sock = None

    def key(self, a, k):
        if k not in DRONE_KEYS:
            return
        if a == "down":
            if k not in self.held:
                self.presses.add(k)   # a new press (ignore repeats)
            self.held.add(k)
        else:
            self.held.discard(k)

    def release_keys(self):
        self.held.clear()

    def status(self, now=None):
        f, now = self.f, now or time.time()
        state = "STOPPED" if f.stopped else "FLYING" if f.flying else "LANDED"
        if f.cmd == CMD_CALIBRATE or (f.cal_done and now - f.cal_end < CALIBRATE_SETTLE_S):
            cal = "calibrating"
        else:
            cal = "ok" if f.cal_done else "needed"
        return {"t": "drone_status", "running": self.running, "dry_run": self.dry_run, "state": state,
                "answered": f.answered, "family": f.family, "cal": cal, "speed": SPEEDS[f.speed],
                "ready": f.ready_logged, "held": sorted(self.held), "move": f.move or "hover",
                "frames": self.frames, "link": self.link}

    def start(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            self.sock.bind(("0.0.0.0", LOCAL_PORT))
        except OSError:
            self.sock.bind(("0.0.0.0", 0))
        self.sock.setblocking(False)
        self.running = True
        if self.dry_run:
            self.log("[DRY RUN] nothing is sent to the drone")
            self.f.drone_answered("classic")
        else:
            self.log(f"Talking to the drone at {self.ip}:{self.port}. Is this computer on its FLOW-UFO Wi-Fi?")
        self.log(f"[INFO] Up speed {self.f.up_speed}%, other moves {SPEEDS[self.f.speed]}%")
        self.task = asyncio.get_running_loop().create_task(self.run())

    def _send(self, data):
        if self.dry_run:
            return
        try:
            self.sock.sendto(data, (self.ip, self.port))
        except OSError:
            if self.link != "cannot send":
                self.link = "cannot send"
                self.log("[LINK] cannot send - is this computer on the drone's FLOW-UFO Wi-Fi?")

    def _frame(self, now):
        held, presses = set(self.held), self.presses
        self.presses = set()
        self._send(bytes([0x01, 0x01]))          # heartbeat
        self._send(self.f.frame(held, presses, now))
        self.frames += 1
        for m in self.f.messages:
            self.log(m)
        self.f.messages.clear()

    async def run(self):
        start = next_t = time.time()
        last_reply, quiet_logged, last_status = 0.0, False, 0.0
        try:
            while self.running:
                now = time.time()
                while True:
                    try:
                        data, src = self.sock.recvfrom(64)
                    except (BlockingIOError, OSError):
                        break
                    fam = family_from_status(data) if src[0] == self.ip else None
                    if fam:
                        self.f.drone_answered(fam)
                        last_reply = now
                        if quiet_logged:
                            quiet_logged = False
                            self.link = ""
                            self.log("[LINK] drone answering again")
                if not self.dry_run and not quiet_logged and now - max(last_reply, start) > 3.0:
                    quiet_logged = True
                    self.link = "no reply 3 s"
                    self.log("[LINK] no reply from the drone for 3 s" +
                             (" (normal while flying on some drones)" if self.f.flying else
                              " - check this computer is on its FLOW-UFO Wi-Fi"))
                self._frame(now)
                if now - last_status >= 0.2:
                    last_status = now
                    self.status_cb(self.status(now))
                next_t += FRAME_S
                await asyncio.sleep(max(0.0, next_t - time.time()))
                if time.time() - next_t > 0.5:
                    next_t = time.time()
        finally:
            pass

    async def stop(self, land=True):
        """Land first if flying (like Ctrl+C in drone_key_control.py), then stop."""
        if self.running and land and self.f.flying and self.f.land(time.time()):
            self.log("[INFO] landing before disconnect...")
            self.held.clear()
            await asyncio.sleep(FRAME_S * (COMMAND_FRAMES + 3))   # the frame loop sends the land command
        self.running = False
        if self.task:
            try:
                await asyncio.wait_for(self.task, 1.0)
            except Exception:
                pass
        if self.sock:
            self.sock.close()
        self.status_cb(self.status())


# ============================================================================
# WebSocket server
# ============================================================================
class Bridge:
    def __init__(self, args):
        self.args = args
        self.clients = set()
        self.keys = KeyInjector(args.keys)
        self.drone = None
        self.allowed = {o.rstrip("/") for o in args.allow_origin + load_config_origins()}

    def stamp(self, msg):
        print(time.strftime("%H:%M:%S ") + msg, flush=True)

    def broadcast(self, obj):
        data = json.dumps(obj)
        for ws in list(self.clients):
            asyncio.ensure_future(self._safe_send(ws, data))

    async def _safe_send(self, ws, data):
        try:
            await ws.send(data)
        except Exception:
            pass

    def log(self, src, msg):
        self.stamp(f"[{src}] {msg}" if src != "drone" else msg)
        self.broadcast({"t": "log", "src": src, "msg": msg})

    def origin_ok(self, origin):
        if self.args.allow_any_origin:
            return True
        if not origin:              # non-browser client (scripts, tests)
            return True
        if origin.rstrip("/") in self.allowed:
            return True
        host = urlparse(origin).hostname or ""
        return host in ("localhost", "127.0.0.1", "::1", "[::1]")

    def hello(self):
        return {"t": "hello", "version": VERSION, "platform": sys.platform,
                "keys_backend": self.keys.backend + (f" ({self.keys.error})" if self.keys.error else ""),
                "drone_ip": DRONE_IP}

    async def handler(self, ws):
        try:
            origin = ws.request.headers.get("Origin")
        except AttributeError:
            origin = ws.request_headers.get("Origin")   # older websockets
        if not self.origin_ok(origin):
            self.stamp(f"[bridge] refused connection from origin {origin} (use --allow-origin {origin})")
            await ws.close(1008, "origin not allowed - start bridge.py with --allow-origin " + str(origin))
            return
        self.clients.add(ws)
        self.stamp(f"[bridge] web app connected ({origin or 'no origin'}) - {len(self.clients)} client(s)")
        await ws.send(json.dumps(self.hello()))
        if self.drone:
            await ws.send(json.dumps(self.drone.status()))
        try:
            async for raw in ws:
                try:
                    m = json.loads(raw)
                except ValueError:
                    continue
                await self.on_message(ws, m)
        except Exception:
            pass
        finally:
            self.clients.discard(ws)
            self.stamp(f"[bridge] web app disconnected - {len(self.clients)} client(s)")
            if not self.clients:
                self.keys.release_all()
                if self.drone and self.drone.running:
                    self.drone.release_keys()
                    if self.args.land_on_disconnect:
                        self.log("drone", "[SAFETY] web app gone - landing")
                        await self.drone.stop(land=True)
                        self.drone = None
                    else:
                        self.log("drone", "[SAFETY] web app gone - sticks neutral (hovering)")

    async def on_message(self, ws, m):
        t = m.get("t")
        if t == "hello":
            await ws.send(json.dumps(self.hello()))
        elif t == "key":
            k, a = str(m.get("k", "")), m.get("a")
            ok = self.keys.down(k) if a == "down" else self.keys.up(k)
            if not ok and self.keys.backend == "none":
                await ws.send(json.dumps({"t": "error", "msg": f"key presses unavailable: {self.keys.error}"}))
        elif t == "release_all":
            self.keys.release_all()
            if self.drone:
                self.drone.release_keys()
        elif t == "drone_connect":
            if self.drone and self.drone.running:
                await self.drone.stop(land=True)
            self.drone = DroneLink(
                ip=str(m.get("ip") or DRONE_IP), port=int(m.get("port") or DRONE_PORT),
                dry_run=bool(m.get("dry_run")), up_speed=int(m.get("up_speed") or UP_SPEED),
                step=float(m.get("step") or MOVE_STEP_S),
                log=lambda s: self.log("drone", s), status=self.broadcast)
            self.drone.start()
        elif t == "drone_disconnect":
            if self.drone:
                await self.drone.stop(land=True)
                self.log("drone", "[INFO] drone disconnected")
                self.drone = None
                self.broadcast({"t": "drone_status", "running": False, "dry_run": False, "state": "LANDED",
                                "answered": False, "family": None, "cal": "needed", "speed": 50, "ready": False,
                                "held": [], "move": "hover", "frames": 0, "link": ""})
        elif t == "drone_key":
            if self.drone and self.drone.running:
                self.drone.key(m.get("a"), str(m.get("k", "")))

    async def main(self):
        try:
            from websockets.asyncio.server import serve
        except ImportError:
            try:
                from websockets.server import serve   # websockets < 13
            except ImportError:
                raise SystemExit("Missing package: pip install websockets pynput")
        self.stamp(f"[bridge] key presses: {self.keys.backend}" + (f"  ({self.keys.error})" if self.keys.error else ""))
        if self.keys.backend == "none" and sys.platform.startswith("linux"):
            self.stamp("[bridge] Linux tip: sudo usermod -aG input $USER (log out/in) for uinput, or run under X11 for pynput")
        if sys.platform == "darwin":
            self.stamp("[bridge] macOS: allow your Terminal under Privacy & Security > Accessibility, or keys are ignored")
        if self.allowed:
            self.stamp("[bridge] trusted websites: " + ", ".join(sorted(self.allowed)))
        try:
            server = serve(self.handler, "127.0.0.1", self.args.port)
            async with server:
                print("")
                print("  ==========================================================")
                print("   NPG Helper is running!")
                print("   Keep this window open, and go back to the website.")
                print("   It connects by itself. (Close this window to stop.)")
                print("  ==========================================================")
                print("")
                self.stamp(f"[bridge] listening on ws://127.0.0.1:{self.args.port}")
                await asyncio.Future()
        except OSError as e:
            if e.errno in (48, 98, 10048) or "address already in use" in str(e).lower():
                print("")
                print("  The NPG Helper is ALREADY RUNNING in another window.")
                print("  You can close this one and go back to the website.")
                print("")
                raise SystemExit(1)
            raise

    async def shutdown(self):
        self.keys.release_all()
        if self.drone and self.drone.running:
            await self.drone.stop(land=True)


def load_config_origins():
    """Websites listed in config.json next to this file (written by the web app's download button)."""
    path = os.path.join(HERE, "config.json")
    try:
        with open(path, encoding="utf-8") as f:
            cfg = json.load(f)
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as e:
        print(f"[bridge] could not read {path}: {e}", flush=True)
        return []
    origins = cfg.get("allow_origins") or []
    if isinstance(origins, str):
        origins = [origins]
    return [str(o) for o in origins if str(o).startswith(("http://", "https://"))]


def main():
    ap = argparse.ArgumentParser(description="Local bridge: real key presses + FLOW-UFO drone for the NPG web app")
    ap.add_argument("--port", type=int, default=8770)
    ap.add_argument("--keys", choices=["auto", "uinput", "pynput", "log", "none"], default="auto",
                    help="how to press keys (default auto). 'log' only prints them.")
    ap.add_argument("--allow-origin", action="append", default=[],
                    help="extra web origin allowed to connect, e.g. https://my-app.netlify.app (repeatable)")
    ap.add_argument("--allow-any-origin", action="store_true", help="accept any web page (not recommended)")
    ap.add_argument("--land-on-disconnect", action="store_true",
                    help="land the drone if the web page closes (default: hover, like drone_key_control.py)")
    args = ap.parse_args()
    b = Bridge(args)
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    try:
        loop.run_until_complete(b.main())
    except KeyboardInterrupt:
        print("\nStopping...")
        loop.run_until_complete(b.shutdown())
    finally:
        print("Done.")


if __name__ == "__main__":
    main()
