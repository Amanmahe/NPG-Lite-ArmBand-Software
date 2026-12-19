# NPG-Lite ArmBand: Next.js app + local bridge

This project has two parts:

```
 NPG-Lite band ──Bluetooth──▶  WEB APP (Next.js, in Chrome/Edge)
                               - TFLite gesture recognition
                               - record / train / live view
                               - gesture → key / drone mapping
                                        │ WebSocket ws://localhost:8770
                                        ▼
                               BRIDGE (bridge/bridge.py, on your PC)
                               - real key presses in any app or game
                               - FLOW-UFO drone over Wi-Fi (UDP)
```

The web app does everything it can inside the browser. The **bridge** only
does the two things a browser is not allowed to do:

- press real keys in other programs
- send Wi-Fi packets to the drone

The drone part of the bridge uses the same protocol and safety rules as
`drone_key_control.py`. The code was copied from that file unchanged:
- calibrate before take-off
- a 3 s settle time after calibrating
- a 5 s cooldown after landing
- emergency stop, and R to clear it
- control frames sent 20 times per second

## 1. Start the web app

You need **Node.js 20+** (https://nodejs.org).

- Windows: double-click `start_web.bat`
- macOS / Linux: run `./start_web.sh`. On macOS you can double-click
  `start_web.command` instead.

Then open **http://localhost:3000** in **Chrome or Edge**.

To run it by hand:
```bash
cd web
npm install        # first time only
npm run dev        # http://localhost:3000
```

**To publish it on GitHub Pages (automatic):**
1. Push this folder to a GitHub repository (branch `main` or `master`).
2. On GitHub open **Settings → Pages** and set **Source** to **GitHub Actions**.
3. The workflow `.github/workflows/deploy.yml` now builds and publishes the
   site on every push. Watch it in the **Actions** tab; the site address is
   shown there when it finishes (`https://<user>.github.io/<repo>/`).
   The sub-path is set for you. Pull requests are only built, not published.

**To host it somewhere else:**
- `cd web && npm run build` writes a static site to `web/out/`. Upload
  that folder to Netlify, Vercel or GitHub Pages (it must be served over
  **https**, or Bluetooth won't work).
- If it is served under a sub-path (for example
  `username.github.io/repo`), build with `NEXT_PUBLIC_BASE_PATH=/repo`.
- The build copies `bridge/` into `web/public/bridge/` (see
  `web/scripts/copy-bridge.mjs`). That is what the site's **Download
  helper** button zips up, so rebuild after changing anything in `bridge/`.
- Nothing else to configure: the downloaded helper contains a `config.json`
  with the address of the site it came from, and only trusts that site
  (plus localhost).

## 2. The helper (bridge) for real keys or the drone

Users don't need to do anything technical. When they press something
that needs the helper (Connect drone, a drone button, or Start gesture
control with "Computer keyboard" or "Drone"), a dialog opens with three
steps:

1. **Download** NPG-Helper.zip. The zip is built in the browser.
2. **Unzip** it.
3. **Double-click** `START-Windows.bat`, `START-Mac.command` or `START-Linux.sh`.

The page looks for the helper by itself. When it finds it, the dialog
closes and the action they asked for carries on. Every problem (helper
stopped, drone not answering, "can't take off yet", etc.) shows as a toast.

The start scripts set everything up the first time they run:
- **Windows:** finds Python, or installs it with `winget`, then pip-installs
  `websockets` and `pynput`.
- **macOS / Linux:** create a private `.venv` in the helper folder and
  install the same packages there.

Running a second copy just says the helper is already running.

To run it from this repo instead: `bridge/start_bridge.sh` (or `.bat` /
`.command`), or `python bridge/bridge.py`.

**One-time OS permissions for key presses:**
- **Windows:** nothing is needed. If a game ignores the keys, run the bridge
  as Administrator.
- **macOS:** go to System Settings → Privacy & Security → **Accessibility**
  and allow your Terminal. Without this, keys are silently ignored.
- **Linux:** run `sudo usermod -aG input $USER`, then log out and back in.
  This lets the bridge use uinput, which works on Wayland and X11.

To test without pressing anything, run `python bridge/bridge.py --keys log`.
It prints the keys instead of pressing them.

## 3. Use it

1. **Live tab:** click **Connect band**, or **Replay CSV** to test without
   the band. Check that the hand follows your gestures.
2. **Key Press tab:**
   - **Before you start** lists what is still missing (band, helper), each
     with a button to fix it. Pick a key under each gesture card, then click
     **Start pressing keys**. The card of the gesture you are doing lights up.
   - Tap / Repeat / Hold is under **More options**.
   - **Arm poses** (tick *Arm poses too*): add as many poses as you want
     (up to 8), with or without a REST pose. Give each one a name and a key.
     Use **Up** / **Down** to set the order they are recorded in, then press
     **Record all poses** (or **Record** on a single pose). Recordings are
     saved for each band. The same poses are used on the Drone tab, each with
     its own drone command.
   - Real keys go to whichever window is in front. Try **Practice mode**
     first (no helper needed), then click into your game. The **Try it**
     panel shows what was pressed.
   - **Two players at once:** connect a second band as Player 2 on the Live
     tab, then choose **2 players** on Key Press (chosen for you when both
     bands are connected). Each player has their own keys. Press **Start
     both**, or start and stop each player separately.

3. **Drone tab:**
   1. Switch on the drone, put it on a level floor, and join this computer's
      Wi-Fi to `FLOW-UFO-xxxxxx`. The band keeps working over Bluetooth.
   2. Click **Connect drone**, or **Practice (no drone)** to try every button
      without flying. The bar at the top always shows the drone's state and
      the **EMERGENCY STOP** button. The drone
      calibrates by itself once it answers, and take-off is allowed 3 s
      later.
   3. Fly with the buttons or the keyboard. The keys are the same as
      `drone_key_control.py`: T take off · arrows move (hold) · L land ·
      **Esc emergency** · R clear stop · C calibrate · 1/2/3 speed.
   4. Or fly with gestures. In the "Fly with gestures" panel, pick a command
      under each gesture card and click **Start flying with gestures**.
      - The drone is flown with **one armband only**: the first band you
        connect (Player 1). A second band is ignored here.
      - Default: Extension = forward, Flexion = rotate, Pinch = take off.
      - With **Arm poses too** on, the default poses are POSE 1 = climb,
        POSE 2 = down, POSE 3 = land, and REST does nothing.
      - **Hold** (the default, under More options) is best: the drone moves
        while you hold the gesture.

**Safety:**
- The big red **EMERGENCY STOP** (or Esc) cuts the motors immediately.
- If the web page closes, the bridge releases every key and the drone
  hovers.
  - Start the bridge with `--land-on-disconnect` if you'd rather it land.
- Ctrl+C in the bridge window lands the drone before it quits.

## Other tabs

- **Record:** beep-cued recording, the same as `record_gesture.py`.
- **Data:** import or export in the `training_data/<subject>/<gesture>/`
  layout.
- **Train:** CNN, CNN-LSTM or BiLSTM, trained in the browser with
  TensorFlow.js.
  - Every trained model is saved in the **Models** tab automatically
    ("My model 1", "My model 2", ...) and can run live straight away.
  - **Download model (.zip)** gives `model.json`, `model.weights.bin` and
    `meta.json`. Add it again any time on the **Models** tab.
- **Models:** every model you can use: the built-in one, the ones you
  trained, and ones you added.
  - **Use this model**, **Download** (a .zip), rename, or **Remove**. A
    removed built-in model can be brought back.
  - **Add a model:** drop or choose a .zip from this app, a `.tflite` with
    its `meta.json`, or `model.json` + `.bin` + `meta.json`.
  - Models are kept in the browser, and the one you use is remembered.
- **Settings:** the 50/60 Hz notch, confidence thresholds, votes and the
  BLE service UUID.

## Bridge protocol (if you want to drive it from something else)

The bridge uses JSON messages over `ws://localhost:8770`:

| Direction | Message |
|---|---|
| app → bridge | `{"t":"key","a":"down"\|"up","k":"ArrowLeft"}` (names as in `KeyboardEvent.key`) |
| app → bridge | `{"t":"release_all"}` |
| app → bridge | `{"t":"drone_connect","ip":"192.168.1.1","dry_run":false,"up_speed":20,"step":0.5}` |
| app → bridge | `{"t":"drone_key","a":"down"\|"up","k":"t\|l\|c\|r\|1\|2\|3\|up\|down\|left\|right\|esc"}` |
| app → bridge | `{"t":"drone_disconnect"}` (lands first if flying) |
| bridge → app | `hello`, `drone_status` (5 times per second), `log`, `error` |

The bridge only listens on 127.0.0.1. It only accepts web pages from
`localhost` unless you add `--allow-origin`.

## Files

```
web/                Next.js 16 + React 19 + TypeScript (static export)
  app/              layout (loads TF.js + TFLite WASM), page
  components/       Live, Record, Data, Train, Key Press, Drone, Settings tabs
  lib/              dsp (filters), sources (Web Bluetooth/replay), engine (window+vote),
                    models (TFLite/TF.js), control (gesture → keyboard/drone),
                    calibrate (arm poses), bridge (WebSocket client), recorder, dataset, trainer
  public/model/     model.tflite + meta.json (your pretrained model)
  public/vendor/    TensorFlow.js, tfjs-tflite (TFLite WebAssembly), JSZip, and
                    handform.js (3D hand; MIT model, notice inside the file)
web/scripts/        copy-bridge.mjs (copies bridge/ into the site at build time)
.github/workflows/  deploy.yml (build + publish to GitHub Pages)
bridge/bridge.py    key presses + FLOW-UFO drone (Python, websockets + pynput)
```
