/**
 * Mixxx HID controller API over a pluggable transport (WebHID in the app). Mixxx HID
 * mappings (Traktor Kontrol S-series, Hercules, ...) talk to the device through the
 * `controller` global and receive input through `<prefix>.incomingData(data, length)`.
 *
 * Mixxx's getInputReport/getFeatureReport are synchronous; WebHID can only RECEIVE input
 * reports as events and read feature reports asynchronously, so here getInputReport returns
 * the last report received with that id (the scripts use it to read initial state, which
 * the device sends on connect anyway) and getFeatureReport returns the last value read.
 */

export interface HidTransport {
  sendReport(reportId: number, data: Uint8Array): Promise<void> | void;
  sendFeatureReport(reportId: number, data: Uint8Array): Promise<void> | void;
  receiveFeatureReport?(reportId: number): Promise<Uint8Array>;
}

function bytes(data: ArrayBuffer | ArrayBufferView | number[], length?: number): Uint8Array {
  const u =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : Uint8Array.from(data);
  return length != null && length < u.length ? u.subarray(0, length) : u;
}

export class HidController {
  private readonly lastInput = new Map<number, Uint8Array>();
  private readonly lastFeature = new Map<number, Uint8Array>();
  private readonly lastSent = new Map<number, string>();

  /**
   * @param sizes report sizes in bytes from the device's report descriptor (WebHID
   *   HIDDevice.collections), so a report that has not arrived yet reads as zeros of the
   *   right length instead of an empty buffer.
   */
  constructor(
    private readonly t: HidTransport,
    private readonly sizes: (kind: 'input' | 'feature', reportId: number) => number = () => 0,
  ) {}

  /** Read every feature report the device declares BEFORE the mapping's init() runs, so its
   *  synchronous getFeatureReport() calls (calibration data) see real values. */
  async prefetchFeatures(ids: readonly number[]): Promise<void> {
    if (!this.t.receiveFeatureReport) return;
    for (const id of ids) {
      try {
        this.lastFeature.set(id, await this.t.receiveFeatureReport(id));
      } catch {
        /* not readable */
      }
    }
  }

  /** Record an incoming input report (the app forwards it to incomingData too). */
  recordInput(reportId: number, data: Uint8Array): void {
    this.lastInput.set(reportId, data.slice());
  }

  /** Mixxx: data as delivered to incomingData: report id first when the device numbers reports. */
  static framed(reportId: number, data: Uint8Array): Uint8Array {
    if (!reportId) return data;
    const out = new Uint8Array(data.length + 1);
    out[0] = reportId;
    out.set(data, 1);
    return out;
  }

  /** The `controller` global handed to the mapping script. */
  api() {
    return {
      // Mixxx 2.3: controller.send(dataList, length, reportID)
      send: (data: number[] | ArrayBuffer, length?: number, reportId = 0) => void this.t.sendReport(reportId, bytes(data, length)),
      // Mixxx 2.4: skips unchanged reports unless resendUnchanged
      sendOutputReport: (reportId: number, data: ArrayBuffer | ArrayBufferView, resendUnchanged = false) => {
        const b = bytes(data);
        const key = Array.from(b).join(',');
        if (!resendUnchanged && this.lastSent.get(reportId) === key) return;
        this.lastSent.set(reportId, key);
        void this.t.sendReport(reportId, b);
      },
      getInputReport: (reportId: number): ArrayBuffer => {
        const d = this.lastInput.get(reportId);
        return d ? d.slice().buffer : new ArrayBuffer(this.sizes('input', reportId));
      },
      sendFeatureReport: (reportId: number, data: ArrayBuffer | ArrayBufferView) => void this.t.sendFeatureReport(reportId, bytes(data)),
      getFeatureReport: (reportId: number): ArrayBuffer => {
        void this.t.receiveFeatureReport?.(reportId).then((d) => this.lastFeature.set(reportId, d));
        const d = this.lastFeature.get(reportId);
        return d ? d.slice().buffer : new ArrayBuffer(this.sizes('feature', reportId));
      },
      // Mixxx MIDI-style sends are meaningless on HID; accept and ignore.
      sendShortMsg: () => {},
    };
  }
}
