"""
controller_gui.py
-----------------
Qt window for the gesture controller (launcher option 4).

Left side: settings - number of players, tap/hold, dry run, and per player the
band, accelerometer on/off, calibrate or reuse the saved calibration, and the
key for every gesture (pick from the list, or click "Press key..." and press it).

Right side: runs gesture_controller.py --gui as a child process and shows it
live - calibration instructions with a progress bar, one card per player with
the detected gesture, confidence, arm position and the key being pressed, and
the full log.

The controller runs in its own process on purpose: TensorFlow stays out of the
window (it opens instantly), and Stop goes through the controller's normal
shutdown path, which releases every held key and disconnects the bands.

Usage:
    python controller_gui.py
"""

import asyncio
import json
import os
import re
import sys

from PySide6.QtCore import QProcess, QProcessEnvironment, Qt, QThread, QTimer, Signal
from PySide6.QtGui import QFont, QFontDatabase
from PySide6.QtWidgets import (
    QApplication, QCheckBox, QComboBox, QFormLayout, QFrame, QGroupBox,
    QHBoxLayout, QLabel, QMainWindow, QMessageBox, QPlainTextEdit,
    QProgressBar, QPushButton, QScrollArea, QSizePolicy, QSpinBox, QVBoxLayout,
    QWidget,
)

import controller_settings as cs

HERE = os.path.dirname(os.path.abspath(__file__))
CONTROLLER = os.path.join(HERE, "gesture_controller.py")
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
SCAN_SECONDS = 5.0

# Order shown in the key dropdown: "none", arrows/specials, F-keys, letters, digits.
KEY_CHOICES = ["none"] + list(cs.KEY_TABLE)


def _qt_key_map():
    """Qt key code -> our canonical key name, for the "Press key..." capture."""
    K = Qt.Key
    m = {
        K.Key_Left: "left", K.Key_Right: "right", K.Key_Up: "up", K.Key_Down: "down",
        K.Key_Space: "space", K.Key_Return: "enter", K.Key_Enter: "enter",
        K.Key_Tab: "tab", K.Key_Escape: "esc", K.Key_Backspace: "backspace",
        K.Key_Shift: "shift", K.Key_Control: "ctrl", K.Key_Alt: "alt",
        K.Key_PageUp: "pageup", K.Key_PageDown: "pagedown",
        K.Key_Home: "home", K.Key_End: "end",
    }
    if sys.platform == "darwin":
        # Qt reports the physical Control key as Meta on macOS.
        m[K.Key_Meta] = "ctrl"
    for i in range(1, 13):
        m[getattr(K, f"Key_F{i}")] = f"f{i}"
    for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789":
        m[getattr(K, f"Key_{c}")] = c.lower()
    return {int(k.value) if hasattr(k, "value") else int(k): v for k, v in m.items()}


QT_KEYS = _qt_key_map()


# ==============================
# Widgets
# ==============================
class CaptureButton(QPushButton):
    """Click, then press any key: that key is chosen."""
    captured = Signal(str)

    def __init__(self):
        super().__init__("Press key…")
        self.setToolTip("Click, then press the key you want")
        self._capturing = False
        self.clicked.connect(self._toggle)

    def _toggle(self):
        if self._capturing:
            self._stop()
        else:
            self._capturing = True
            self.setText("Press a key now…")
            self.setStyleSheet("background:#fde68a;")
            self.grabKeyboard()

    def _stop(self):
        self._capturing = False
        self.setText("Press key…")
        self.setStyleSheet("")
        self.releaseKeyboard()

    def keyPressEvent(self, event):
        if not self._capturing:
            return super().keyPressEvent(event)
        name = QT_KEYS.get(int(event.key()))
        self._stop()
        if name:
            self.captured.emit(name)
        else:
            QMessageBox.information(self, "Key not supported",
                                    f"That key can't be used. Supported keys:\n{cs.KEY_HELP}")

    def focusOutEvent(self, event):
        if self._capturing:
            self._stop()
        super().focusOutEvent(event)


class KeyPicker(QWidget):
    changed = Signal()

    def __init__(self):
        super().__init__()
        lay = QHBoxLayout(self)
        lay.setContentsMargins(0, 0, 0, 0)
        self.combo = QComboBox()
        for k in KEY_CHOICES:
            self.combo.addItem("(nothing)" if k == "none" else k.upper(), k)
        self.combo.setMinimumWidth(110)
        self.btn = CaptureButton()
        self.btn.captured.connect(self.set_key)
        self.combo.currentIndexChanged.connect(lambda _: self.changed.emit())
        lay.addWidget(self.combo, 1)
        lay.addWidget(self.btn)

    def set_key(self, key):
        idx = self.combo.findData(key or "none")
        self.combo.setCurrentIndex(max(0, idx))

    def key(self):
        k = self.combo.currentData()
        return None if k == "none" else k


class PlayerSettings(QGroupBox):
    changed = Signal()

    def __init__(self, index):
        super().__init__(f"Player {index + 1}")
        self.index = index
        self.calibrations = {}
        form = QFormLayout(self)
        self.form = form

        self.band = QComboBox()
        self.band.setMinimumWidth(260)
        self.band.currentIndexChanged.connect(self._update)
        form.addRow("Band:", self.band)

        self.accel = QCheckBox("Use accelerometer  (arm UP / DOWN + pinch = two keys)")
        self.accel.setToolTip("Off: pinch presses one key and no calibration is needed")
        self.accel.toggled.connect(self._update)
        form.addRow(self.accel)

        self.calibrate = QCheckBox("Calibrate every start")
        self.calibrate.setToolTip("Off: reuse the last calibration saved for this band")
        self.calibrate.toggled.connect(self._update)
        form.addRow(self.calibrate)
        self.cal_info = QLabel()
        self.cal_info.setStyleSheet("color:#555;")
        self.cal_info.setWordWrap(True)
        form.addRow(self.cal_info)

        self.keys = {}
        for action, label in cs.ACTION_LABELS.items():
            kp = KeyPicker()
            kp.changed.connect(self.changed.emit)
            self.keys[action] = kp
            form.addRow(" ".join(label.split()) + ":", kp)

    # ---- bands ----
    def set_bands(self, bands, preferred):
        """bands: [(name, address)]. Keeps the current choice when possible."""
        current = self.address() or preferred
        self.band.blockSignals(True)
        self.band.clear()
        for name, addr in bands:
            self.band.addItem(f"{name}  ({addr})", addr)
        if current and self.band.findData(current) < 0:
            self.band.addItem(f"{current}  (saved - not found in last scan)", current)
        if not bands and not current:
            self.band.addItem("(no band - press Scan)", None)
        idx = self.band.findData(current) if current else -1
        self.band.setCurrentIndex(idx if idx >= 0 else 0)
        self.band.blockSignals(False)
        self._update()

    def address(self):
        return self.band.currentData()

    # ---- load / store ----
    def load(self, p, calibrations):
        self.calibrations = calibrations
        self.accel.setChecked(p["use_accel"])
        self.calibrate.setChecked(p["calibrate"])
        for action, kp in self.keys.items():
            kp.set_key(p["keys"].get(action))
        self._update()

    def store(self, p):
        p["use_accel"] = self.accel.isChecked()
        p["calibrate"] = self.calibrate.isChecked()
        if self.address():
            p["address"] = self.address()
        for action, kp in self.keys.items():
            p["keys"][action] = kp.key()

    def as_player(self):
        p = cs.default_player(self.index)
        self.store(p)
        return p

    def _update(self, *_):
        accel = self.accel.isChecked()
        self.calibrate.setEnabled(accel)
        for action in ("pinch_up", "pinch_down"):
            self.form.setRowVisible(self.keys[action], accel)
        self.form.setRowVisible(self.keys["pinch"], not accel)
        if not accel:
            self.cal_info.setText("No calibration needed with the accelerometer off.")
        else:
            saved = self.calibrations.get(self.address()) if self.address() else None
            when = saved.get("saved_at", "earlier") if saved else None
            if self.calibrate.isChecked():
                self.cal_info.setText("Calibrates every time you press Start."
                                      + (f" (A saved one from {when} exists.)" if saved else ""))
            elif saved:
                self.cal_info.setText(f"Reusing the calibration saved {when} for this band.")
            else:
                self.cal_info.setText("No saved calibration for this band yet - it will "
                                      "calibrate once and save it.")
        self.changed.emit()


class LiveCard(QGroupBox):
    def __init__(self, label):
        super().__init__(f"Player {label[1:]}")
        lay = QVBoxLayout(self)
        self.gesture = QLabel("-")
        f = QFont()
        f.setPointSize(24)
        f.setBold(True)
        self.gesture.setFont(f)
        self.gesture.setAlignment(Qt.AlignCenter)
        lay.addWidget(self.gesture)
        self.conf = QProgressBar()
        self.conf.setRange(0, 100)
        self.conf.setFormat("confidence %p%")
        lay.addWidget(self.conf)
        self.thr = QLabel()
        self.thr.setStyleSheet("color:#555;")
        lay.addWidget(self.thr)
        self.pos = QLabel()
        lay.addWidget(self.pos)
        self.action = QLabel()
        self.action.setWordWrap(True)
        lay.addWidget(self.action)
        self.key = QLabel(" ")
        kf = QFont()
        kf.setPointSize(14)
        kf.setBold(True)
        self.key.setFont(kf)
        self.key.setAlignment(Qt.AlignCenter)
        self.key.setMinimumHeight(36)
        lay.addWidget(self.key)
        lay.addStretch(1)
        self._flash = QTimer(self)
        self._flash.setSingleShot(True)
        self._flash.timeout.connect(self._clear_key)

    def reset(self):
        self.gesture.setText("-")
        self.conf.setValue(0)
        self.thr.setText("")
        self.pos.setText("")
        self.action.setText("")
        self._clear_key()

    def update_status(self, d):
        self.gesture.setText(d["gesture"].upper())
        self.conf.setValue(int(round(d["p"] * 100)))
        self.thr.setText(f"needs {d['thr']:.2f}  ·  model {d['infer_ms']:.0f} ms")
        self.pos.setText(f"Arm position: {d['pos'].upper()}" if d.get("pos") else
                         "Arm position: (accelerometer off)")
        self.action.setText(d["action"])
        if d.get("held"):
            self._show_key(f"HOLDING  {d['held'].upper()}")
        elif not self._flash.isActive():
            self._clear_key()

    def flash_key(self, key):
        self._show_key(f"PRESSED  {key.upper()}")
        self._flash.start(600)

    def _show_key(self, text):
        self.key.setText(text)
        self.key.setStyleSheet("background:#bbf7d0; border-radius:6px;")

    def _clear_key(self):
        self.key.setText(" ")
        self.key.setStyleSheet("")


class CalBanner(QFrame):
    def __init__(self):
        super().__init__()
        self.setFrameShape(QFrame.StyledPanel)
        lay = QVBoxLayout(self)
        self.title = QLabel()
        f = QFont()
        f.setPointSize(20)
        f.setBold(True)
        self.title.setFont(f)
        self.title.setAlignment(Qt.AlignCenter)
        self.detail = QLabel()
        self.detail.setAlignment(Qt.AlignCenter)
        self.bar = QProgressBar()
        self.bar.setRange(0, 100)
        lay.addWidget(self.title)
        lay.addWidget(self.detail)
        lay.addWidget(self.bar)
        self.hide()

    def show_event(self, d):
        player = f"Player {d['player'][1:]}"
        if d.get("countdown") is not None:
            self.setStyleSheet("CalBanner{background:#fef3c7;}")
            self.title.setText(f"{player}: get ready - {d['phase']}")
            self.detail.setText(f"Step {d['step']} of 3 · {d['detail']} · "
                                f"starting in {d['countdown']:.1f} s")
            self.bar.setValue(0)
            self.bar.setFormat("get ready…")
        else:
            self.setStyleSheet("CalBanner{background:#dcfce7;}")
            self.title.setText(f"{player}: {d['text'].split(' ', 1)[-1]} - hold still")
            self.detail.setText(f"Step {d['step']} of 3 · {d['detail']}")
            self.bar.setValue(int(round(d["progress"] * 100)))
            self.bar.setFormat("recording %p%")
        self.show()


class ScanThread(QThread):
    done = Signal(list, str)   # [(name, address)], error text

    def run(self):
        try:
            from bleak import BleakScanner
            devices = asyncio.run(BleakScanner.discover(timeout=SCAN_SECONDS))
            found = sorted({(d.name, d.address) for d in devices
                            if cs.device_name_matches(d.name)}, key=lambda t: t[1].upper())
            self.done.emit(found, "")
        except Exception as ex:
            self.done.emit([], str(ex) or type(ex).__name__)


# ==============================
# Main window
# ==============================
class MainWindow(QMainWindow):
    def __init__(self, config_path):
        super().__init__()
        self.config_path = config_path
        self.cfg = cs.load_config(config_path)
        self.bands = []
        self.proc = None
        self.scan_thread = None
        self._buf = ""
        self._last_error = ""
        self._stopping = False

        self.setWindowTitle("NPG Lite ArmBand - Gesture Controller")
        self.resize(1200, 780)

        root = QWidget()
        self.setCentralWidget(root)
        outer = QHBoxLayout(root)

        # ---------- left: settings ----------
        left = QWidget()
        lv = QVBoxLayout(left)

        general = QGroupBox("General")
        gf = QFormLayout(general)
        self.players = QComboBox()
        self.players.addItem("1 player", 1)
        self.players.addItem("2 players (one band each)", 2)
        self.players.currentIndexChanged.connect(self._players_changed)
        gf.addRow("Players:", self.players)
        self.mode = QComboBox()
        self.mode.addItem("Tap - one gesture = one key press", "tap")
        self.mode.addItem("Repeat - press, release, press... while you hold the gesture",
                          "repeat")
        self.mode.addItem("Hold - key stays down while you hold the gesture", "hold")
        self.mode.currentIndexChanged.connect(self._mode_changed)
        gf.addRow("Press mode:", self.mode)
        self.repeat_ms = QSpinBox()
        self.repeat_ms.setRange(*cs.REPEAT_MS_RANGE)
        self.repeat_ms.setSingleStep(50)
        self.repeat_ms.setSuffix(" ms")
        self.repeat_ms.setToolTip("Time between presses while the gesture is held. "
                                  "Smaller = faster.")
        gf.addRow("Repeat every:", self.repeat_ms)
        self.general_form = gf
        self.dry = QCheckBox("Dry run - detect only, don't press any keys")
        gf.addRow(self.dry)
        lv.addWidget(general)

        scan_row = QHBoxLayout()
        self.scan_btn = QPushButton("Scan for bands")
        self.scan_btn.clicked.connect(self.scan)
        self.scan_info = QLabel("Switch your band(s) on, then scan.")
        self.scan_info.setWordWrap(True)
        scan_row.addWidget(self.scan_btn)
        scan_row.addWidget(self.scan_info, 1)
        lv.addLayout(scan_row)

        self.player_boxes = [PlayerSettings(i) for i in range(cs.MAX_PLAYERS)]
        for pb in self.player_boxes:
            pb.changed.connect(self._check_conflicts)
            lv.addWidget(pb)

        self.conflict = QLabel()
        self.conflict.setStyleSheet("color:#b45309; font-weight:bold;")
        self.conflict.setWordWrap(True)
        lv.addWidget(self.conflict)
        lv.addStretch(1)

        btns = QHBoxLayout()
        self.start_btn = QPushButton("Start")
        self.start_btn.setMinimumHeight(44)
        self.start_btn.setStyleSheet("font-size:16px; font-weight:bold;")
        self.start_btn.clicked.connect(self.start)
        self.stop_btn = QPushButton("Stop")
        self.stop_btn.setMinimumHeight(44)
        self.stop_btn.setEnabled(False)
        self.stop_btn.clicked.connect(self.stop)
        btns.addWidget(self.start_btn, 2)
        btns.addWidget(self.stop_btn, 1)
        lv.addLayout(btns)

        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setWidget(left)
        scroll.setMinimumWidth(500)
        scroll.setSizePolicy(QSizePolicy.Preferred, QSizePolicy.Expanding)
        self.settings_area = left
        outer.addWidget(scroll, 0)

        # ---------- right: live view ----------
        right = QVBoxLayout()
        self.stage = QLabel("Not running")
        sf = QFont()
        sf.setPointSize(13)
        sf.setBold(True)
        self.stage.setFont(sf)
        self.stage.setWordWrap(True)
        right.addWidget(self.stage)

        self.banner = CalBanner()
        right.addWidget(self.banner)

        cards = QHBoxLayout()
        self.cards = {f"P{i + 1}": LiveCard(f"P{i + 1}") for i in range(cs.MAX_PLAYERS)}
        for c in self.cards.values():
            cards.addWidget(c)
        right.addLayout(cards, 1)

        right.addWidget(QLabel("Log"))
        self.log = QPlainTextEdit()
        self.log.setReadOnly(True)
        self.log.setMaximumBlockCount(3000)
        self.log.setFont(QFontDatabase.systemFont(QFontDatabase.FixedFont))
        right.addWidget(self.log, 1)
        outer.addLayout(right, 1)

        self._load_form()
        QTimer.singleShot(300, self.scan)

    # ---------- settings <-> form ----------
    def _load_form(self):
        c = self.cfg
        self.players.setCurrentIndex(self.players.findData(c["players"]))
        self.mode.setCurrentIndex(self.mode.findData(c["press_mode"]))
        self.repeat_ms.setValue(c["repeat_ms"])
        self._mode_changed()
        self.dry.setChecked(c["dry_run"])
        for pb, p in zip(self.player_boxes, c["player_settings"]):
            pb.load(p, c["calibrations"])
            pb.set_bands(self.bands, p.get("address"))
        self._players_changed()

    def _form_into(self, cfg):
        cfg["players"] = self.players.currentData()
        cfg["press_mode"] = self.mode.currentData()
        cfg["repeat_ms"] = self.repeat_ms.value()
        cfg["dry_run"] = self.dry.isChecked()
        for pb, p in zip(self.player_boxes, cfg["player_settings"]):
            pb.store(p)

    def _mode_changed(self, *_):
        self.general_form.setRowVisible(self.repeat_ms,
                                        self.mode.currentData() == "repeat")

    def n_players(self):
        return self.players.currentData()

    def _players_changed(self, *_):
        n = self.n_players()
        for i, pb in enumerate(self.player_boxes):
            pb.setVisible(i < n)
        for i, card in enumerate(self.cards.values()):
            card.setVisible(i < n)
        self._check_conflicts()

    def _check_conflicts(self):
        n = self.n_players()
        if n is None:
            return
        tmp = {"players": n,
               "player_settings": [pb.as_player() for pb in self.player_boxes]}
        clash = cs.key_conflicts(tmp)
        msgs = []
        if clash:
            msgs.append("Both players use: " + ", ".join(sorted(k.upper() for k in clash)))
        if n == 2:
            a, b = (pb.address() for pb in self.player_boxes[:2])
            if a and a == b:
                msgs.append("Both players have the same band selected.")
        self.conflict.setText("  ·  ".join(msgs))

    # ---------- scanning ----------
    def scan(self):
        if self.scan_thread is not None or self.proc is not None:
            return
        self.scan_btn.setEnabled(False)
        self.start_btn.setEnabled(False)
        self.scan_info.setText(f"Scanning for bands ({SCAN_SECONDS:.0f} s)…")
        self.scan_thread = ScanThread()
        self.scan_thread.done.connect(self._scan_done)
        self.scan_thread.start()

    def _scan_done(self, found, error):
        self.scan_thread.wait()
        self.scan_thread = None
        self.scan_btn.setEnabled(True)
        self.start_btn.setEnabled(self.proc is None)
        if error:
            self.scan_info.setText(f"Scan failed: {error}. Is Bluetooth on?")
            return
        self.bands = found
        if not found:
            self.scan_info.setText("No band found. Switch it on, keep it close, close "
                                   "any other app using it, and scan again.")
        else:
            self.scan_info.setText(f"Found {len(found)} band(s).")
        saved = [p.get("address") for p in self.cfg["player_settings"]]
        found_addrs = [a for _, a in found]
        p1 = self.player_boxes[0]
        p1.set_bands(found, saved[0] if saved[0] in found_addrs else
                     (found_addrs[0] if found_addrs else saved[0]))
        p2_default = saved[1] if saved[1] in found_addrs else next(
            (a for a in found_addrs if a != p1.address()), saved[1])
        self.player_boxes[1].set_bands(found, p2_default)
        self._check_conflicts()

    # ---------- running ----------
    def start(self):
        n = self.n_players()
        addrs = [pb.address() for pb in self.player_boxes[:n]]
        if not all(addrs):
            QMessageBox.warning(self, "Choose a band",
                                "Pick a band for every player (press Scan first).")
            return
        if len(set(addrs)) != n:
            QMessageBox.warning(self, "Same band twice",
                                "Each player needs their own band.")
            return
        # Re-read the file first: the controller saves new calibrations into
        # it, and the copy loaded at startup would overwrite them.
        cfg = cs.load_config(self.config_path)
        self._form_into(cfg)
        cs.save_config(cfg, self.config_path)
        self.cfg = cfg

        self.log.clear()
        self._last_error = ""
        self._stopping = False
        for c in self.cards.values():
            c.reset()
        self.banner.hide()
        self._set_running(True)
        self._set_stage("Starting…", "#1d4ed8")

        proc = QProcess(self)
        env = QProcessEnvironment.systemEnvironment()
        env.insert("PYTHONUNBUFFERED", "1")
        env.insert("PYTHONIOENCODING", "utf-8")
        env.insert("TF_CPP_MIN_LOG_LEVEL", "2")
        proc.setProcessEnvironment(env)
        proc.setWorkingDirectory(HERE)
        proc.setProcessChannelMode(QProcess.MergedChannels)
        proc.readyReadStandardOutput.connect(self._read_output)
        proc.finished.connect(self._finished)
        proc.errorOccurred.connect(self._proc_error)
        self.proc = proc
        proc.start(sys.executable, ["-u", CONTROLLER, "--gui", "--config", self.config_path])

    def stop(self):
        if self.proc is None or self._stopping:
            return
        self._stopping = True
        self._set_stage("Stopping - releasing keys and disconnecting…", "#b45309")
        self.stop_btn.setEnabled(False)
        self.proc.write(b"stop\n")
        proc = self.proc
        # Last resort if the controller is stuck (e.g. still loading TensorFlow).
        QTimer.singleShot(20000, lambda: proc.state() != QProcess.NotRunning and proc.kill())

    def _set_running(self, running):
        self.settings_area.setEnabled(not running)
        self.start_btn.setEnabled(not running)
        self.stop_btn.setEnabled(running)

    def _set_stage(self, text, color="#111"):
        self.stage.setText(text)
        self.stage.setStyleSheet(f"color:{color};")

    def _read_output(self):
        data = bytes(self.proc.readAllStandardOutput()).decode("utf-8", "replace")
        self._buf += data
        *lines, self._buf = self._buf.split("\n")
        for line in lines:
            # \r-redrawn terminal lines: keep each piece as its own line
            for part in line.split("\r"):
                part = ANSI_RE.sub("", part).rstrip()
                if not part:
                    continue
                if part.startswith("@@"):
                    try:
                        self._event(json.loads(part[2:]))
                    except ValueError:
                        self.log.appendPlainText(part)
                else:
                    self.log.appendPlainText(part)
                    if "[ERROR]" in part:
                        self._last_error = part.split("[ERROR]", 1)[1].strip()

    def _event(self, d):
        ev = d.get("ev")
        if ev == "status":
            for p in d["players"]:
                card = self.cards.get(p["label"])
                if card:
                    card.update_status(p)
        elif ev == "cal":
            self.banner.show_event(d)
        elif ev == "cal_done":
            self.banner.hide()
        elif ev == "ready":
            self.banner.hide()
        elif ev == "key":
            card = self.cards.get(d["player"])
            if card:
                card.flash_key(d["key"])
        elif ev == "stage":
            color = "#15803d" if d["text"].startswith("Running") else "#1d4ed8"
            if not self._stopping:
                self._set_stage(d["text"], color)
        elif ev == "error":
            self._last_error = d["msg"]
            self._set_stage("Error: " + d["msg"], "#b91c1c")

    def _proc_error(self, err):
        if err == QProcess.FailedToStart:
            self._last_error = f"could not start {CONTROLLER} with {sys.executable}"

    def _finished(self, code, _status):
        if self._buf.strip():
            self._buf += "\n"
            self._read_output_tail()
        self.proc = None
        self.banner.hide()
        self._set_running(False)
        # Pick up calibrations / band choices the controller saved.
        self.cfg = cs.load_config(self.config_path)
        for pb in self.player_boxes:
            pb.calibrations = self.cfg["calibrations"]
            pb._update()
        # A Bluetooth failure ends the controller normally (exit code 0), so an
        # error it reported counts too - unless the user pressed Stop.
        if self._stopping or (code == 0 and not self._last_error):
            self._set_stage("Stopped", "#111")
        else:
            msg = self._last_error or f"the controller exited with code {code} - see the log."
            self._set_stage("Stopped with an error: " + msg, "#b91c1c")
            QMessageBox.warning(self, "Gesture controller stopped", msg)

    def _read_output_tail(self):
        for part in self._buf.replace("\r", "\n").split("\n"):
            part = ANSI_RE.sub("", part).rstrip()
            if part and not part.startswith("@@"):
                self.log.appendPlainText(part)
                if "[ERROR]" in part:
                    self._last_error = part.split("[ERROR]", 1)[1].strip()
        self._buf = ""

    def closeEvent(self, event):
        if self.proc is not None:
            self.stop()
            # Give it time to lift held keys and disconnect the bands.
            if not self.proc.waitForFinished(15000):
                self.proc.kill()
                self.proc.waitForFinished(2000)
        if self.scan_thread is not None:
            self.scan_thread.wait(int(SCAN_SECONDS * 1000) + 2000)
        super().closeEvent(event)


def main():
    import argparse
    ap = argparse.ArgumentParser(description="Qt window for the gesture controller")
    ap.add_argument("--config", default=cs.CONFIG_FILE)
    args = ap.parse_args()
    app = QApplication(sys.argv)
    app.setApplicationName("Gesture Controller")
    win = MainWindow(os.path.abspath(args.config))
    win.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
