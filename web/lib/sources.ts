// Data sources. Each calls onSample(emg[3], accel[3], counter) once per sample
// (500 Hz), EMG already notch+EMG filtered - exactly what the Python scripts
// wrote to CSV and fed to the model.
import { ChannelFilters, type NotchType } from "./dsp";

export const BLE = {
  // NPG-Lite firmware service (same as the Chords web app). Editable in Settings.
  SERVICE_UUID: "4fafc201-1fb5-459e-8fcc-c5c9c331914b",
  DATA_CHAR_UUID: "beb5483e-36e1-4688-b7f5-ea07361b26a8",
  CONTROL_CHAR_UUID: "0000ff01-0000-1000-8000-00805f9b34fb",
  IMU_CHAR_UUID: "5a153fa9-7be0-400c-8ef8-d84502b31c4d",
  NAME_PREFIX: "NPG",
  SAMPLES_PER_PACKET: 20,
  IMU_SAMPLE_LEN: 7,
  CHANNELS: 3,
} as const;

export type Vec3 = [number, number, number];
export type SampleFn = (emg: Vec3, accel: Vec3, counter: number) => void;

export interface Source {
  kind: "ble" | "replay";
  name: string;
  sr: number;
  dropped: number;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class BleSource implements Source {
  kind = "ble" as const;
  name = "NPG-Lite";
  dropped = 0;
  hasImu = false;
  private accel: Vec3 = [0, 0, 0];
  private lastCounter = -1;
  private closing = false;
  /** Bands in use now, so the same band is never given to both players. */
  private static inUse = new Set<string>();
  private taken = "";
  private device?: BluetoothDevice;
  private dataChar?: BluetoothRemoteGATTCharacteristic;
  private ctrlChar?: BluetoothRemoteGATTCharacteristic;
  private imuChar?: BluetoothRemoteGATTCharacteristic | null;
  private filters!: ChannelFilters;

  constructor(private opts: {
    sr: number; notchType: NotchType; serviceUuid: string;
    onSample: SampleFn; onStatus: (m: string) => void; onDisconnect: () => void;
  }) {}
  get sr() { return this.opts.sr; }

  static supported() { return typeof navigator !== "undefined" && !!navigator.bluetooth; }

  async connect() {
    if (!BleSource.supported()) throw new Error("Web Bluetooth isn't available. Use Chrome or Edge, on https:// or http://localhost.");
    const svcUuid = this.opts.serviceUuid.toLowerCase();
    this.opts.onStatus("Pick your NPG-Lite band in the browser popup…");
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: BLE.NAME_PREFIX }, { namePrefix: "npg" }],
      optionalServices: [svcUuid, BLE.SERVICE_UUID],
    });
    this.name = this.device.name || "NPG-Lite";
    if (BleSource.inUse.has(this.device.id)) {
      this.device = undefined;   // leave the other player's connection alone
      throw new Error(`${this.name} is already connected to the other player. Switch on the second band and choose that one.`);
    }
    this.taken = this.device.id;
    BleSource.inUse.add(this.taken);
    this.device.addEventListener("gattserverdisconnected", () => { this.free(); if (!this.closing) this.opts.onDisconnect(); });
    this.opts.onStatus(`Connecting to ${this.name}…`);
    const server = await this.device.gatt!.connect();

    let services: BluetoothRemoteGATTService[] = [];
    try { services = [await server.getPrimaryService(svcUuid)]; }
    catch { services = await server.getPrimaryServices().catch(() => []); }
    let svc: BluetoothRemoteGATTService | null = null;
    for (const s of services) {
      try { await s.getCharacteristic(BLE.DATA_CHAR_UUID); svc = s; break; } catch { /* next */ }
    }
    if (!svc) throw new Error("Connected, but the EMG data characteristic wasn't found. Check the BLE service UUID in Settings.");

    this.dataChar = await svc.getCharacteristic(BLE.DATA_CHAR_UUID);
    this.ctrlChar = await svc.getCharacteristic(BLE.CONTROL_CHAR_UUID);
    try { this.imuChar = await svc.getCharacteristic(BLE.IMU_CHAR_UUID); } catch { this.imuChar = null; }

    this.filters = new ChannelFilters(BLE.CHANNELS, this.sr, this.opts.notchType);
    this.dataChar.addEventListener("characteristicvaluechanged", (e) => this.handleData((e.target as BluetoothRemoteGATTCharacteristic).value!));
    await this.dataChar.startNotifications();
    if (this.imuChar) {
      this.imuChar.addEventListener("characteristicvaluechanged", (e) => this.handleImu((e.target as BluetoothRemoteGATTCharacteristic).value!));
      try { await this.imuChar.startNotifications(); } catch { this.imuChar = null; }
    }
    const enc = new TextEncoder();
    await this.ctrlChar.writeValueWithResponse(enc.encode("STOP"));
    await sleep(100);
    await this.ctrlChar.writeValueWithResponse(enc.encode("START"));
    this.opts.onStatus(`Streaming from ${this.name}${this.imuChar ? "" : " (no IMU - accel stays 0)"}`);
  }

  handleImu(dv: DataView) {
    const n = dv.byteLength;
    if (n === 0 || n % BLE.IMU_SAMPLE_LEN !== 0) return;
    const off = n - BLE.IMU_SAMPLE_LEN; // newest sample in the batch
    this.accel = [dv.getInt16(off + 1, false), dv.getInt16(off + 3, false), dv.getInt16(off + 5, false)];
    this.hasImu = true;
  }

  handleData(dv: DataView) {
    const ch = BLE.CHANNELS, stride = 1 + ch * 2;
    if (dv.byteLength !== BLE.SAMPLES_PER_PACKET * stride) return; // partial packet
    let off = 0;
    for (let i = 0; i < BLE.SAMPLES_PER_PACKET; i++) {
      const counter = dv.getUint8(off);
      if (this.lastCounter >= 0) {
        const gap = (counter - this.lastCounter + 256) % 256;
        if (gap > 1) this.dropped += gap - 1;
      }
      this.lastCounter = counter;
      const emg: Vec3 = [0, 0, 0];
      for (let c = 0; c < ch; c++) {
        const raw = (dv.getUint8(off + 1 + c * 2) << 8) | dv.getUint8(off + 2 + c * 2);
        emg[c] = this.filters.process(c, raw);
      }
      off += stride;
      this.opts.onSample(emg, this.accel, counter);
    }
  }

  private free() { if (this.taken) BleSource.inUse.delete(this.taken); this.taken = ""; }

  async disconnect() {
    this.closing = true;
    try { await this.ctrlChar?.writeValueWithResponse(new TextEncoder().encode("STOP")); } catch { /* gone */ }
    try { await this.dataChar?.stopNotifications(); } catch { /* gone */ }
    try { await this.imuChar?.stopNotifications(); } catch { /* gone */ }
    try { this.device?.gatt?.disconnect(); } catch { /* gone */ }
    this.free();
  }
}

/** Plays back an already-filtered recording (n*6 floats) in real time, looping. */
export class ReplaySource implements Source {
  kind = "replay" as const;
  dropped = 0;
  sr = 500;
  private n: number;
  private pos = 0;
  private sent = 0;
  private t0 = 0;
  private timer?: ReturnType<typeof setInterval>;
  constructor(private rows: Float32Array, public name: string, private onSample: SampleFn, private onStatus: (m: string) => void) {
    this.n = rows.length / 6;
  }
  async connect() {
    this.t0 = performance.now(); this.sent = 0;
    this.timer = setInterval(() => this.tick(), 20);
    this.onStatus(`Replaying ${this.name} (${(this.n / this.sr).toFixed(1)} s, looping)`);
  }
  private tick() {
    const due = Math.floor(((performance.now() - this.t0) * this.sr) / 1000);
    const k = Math.max(0, Math.min(due - this.sent, this.sr));
    const r = this.rows;
    for (let i = 0; i < k; i++) {
      const o = this.pos * 6;
      this.onSample([r[o], r[o + 1], r[o + 2]], [r[o + 3], r[o + 4], r[o + 5]], this.pos & 255);
      this.pos = (this.pos + 1) % this.n;
    }
    this.sent += k;
    if (due - this.sent > this.sr) this.sent = due; // tab was hidden: skip ahead
  }
  async disconnect() { clearInterval(this.timer); }
}
