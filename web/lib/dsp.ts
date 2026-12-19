// Notch + EMG band filters: exact port of NotchFilter / EXGFilter from
// record_gesture.py and gesture_ui_server.py (verified bit-identical).
// The model was trained on data filtered with these biquads - don't change them.

export type NotchType = 0 | 1 | 2; // off | 50 Hz | 60 Hz

const NOTCH: Record<number, Record<number, number[]>> = {
  500: {
    1: [-1.56858163, 0.96424138, 0.96508099, -1.56202714, 0.96508099, -1.61100358, 0.96592171, 1.0, -1.61854514, 1.0],
    2: [-1.40810535, 0.96443153, 0.96508099, -1.40747202, 0.96508099, -1.45687509, 0.96573127, 1.0, -1.45839783, 1.0],
  },
  250: {
    1: [-0.53127491, 0.93061518, 0.93137886, -0.57635175, 0.93137886, -0.66243374, 0.93214913, 1.0, -0.61881558, 1.0],
    2: [-0.05269865, 0.93123336, 0.93137886, -0.11711144, 0.93137886, -0.18985625, 0.93153034, 1.0, -0.12573985, 1.0],
  },
};

export class NotchFilter {
  private z1_1 = 0; private z2_1 = 0; private z1_2 = 0; private z2_2 = 0;
  private x_1 = 0; private x_2 = 0;
  constructor(private sr: number) {}
  process(input: number, notchType: NotchType): number {
    const b = notchType ? NOTCH[this.sr]?.[notchType] : undefined;
    if (!b) return input;
    let out = input;
    this.x_1 = out - b[0] * this.z1_1 - b[1] * this.z2_1;
    out = b[2] * this.x_1 + b[3] * this.z1_1 + b[4] * this.z2_1;
    this.z2_1 = this.z1_1; this.z1_1 = this.x_1;
    this.x_2 = out - b[5] * this.z1_2 - b[6] * this.z2_2;
    out = b[7] * this.x_2 + b[8] * this.z1_2 + b[9] * this.z2_2;
    this.z2_2 = this.z1_2; this.z1_2 = this.x_2;
    return out;
  }
}

export class EXGFilter {
  private z1 = 0; private z2 = 0; private x4 = 0;
  constructor(private sr: number) {}
  process(input: number): number {
    let out = input;
    if (this.sr === 500) {
      this.x4 = out - -0.82523238 * this.z1 - 0.29463653 * this.z2;
      out = 0.52996723 * this.x4 + -1.05993445 * this.z1 + 0.52996723 * this.z2;
      this.z2 = this.z1; this.z1 = this.x4;
    } else if (this.sr === 250) {
      this.x4 = out - 0.22115344 * this.z1 - 0.18023207 * this.z2;
      out = 0.23976966 * this.x4 + -0.47953932 * this.z1 + 0.23976966 * this.z2;
      this.z2 = this.z1; this.z1 = this.x4;
    }
    return out;
  }
}

/** One notch + EMG chain per channel (never share filter state between channels). */
export class ChannelFilters {
  private notch: NotchFilter[];
  private emg: EXGFilter[];
  constructor(channels: number, sr: number, private notchType: NotchType) {
    this.notch = Array.from({ length: channels }, () => new NotchFilter(sr));
    this.emg = Array.from({ length: channels }, () => new EXGFilter(sr));
  }
  process(ch: number, raw: number): number {
    return this.emg[ch].process(this.notch[ch].process(raw, this.notchType));
  }
}
