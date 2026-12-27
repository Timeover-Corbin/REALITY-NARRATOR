import type { Chattiness, Frame } from './types';

// Camera heuristics, not a semantic action detector. The periodic check lets
// the vision model catch subtle changes that a thumbnail will miss.
export const intervals = { quiet: 30, normal: 20, unhinged: 10 };
const settings = {
  quiet:     { lumaDelta: 20, fraction: 0.03 },
  normal:    { lumaDelta: 16, fraction: 0.015 },
  unhinged:  { lumaDelta: 14, fraction: 0.0075 },
};

function changed(reference: Uint8Array, sample: Uint8Array, delta: number, fraction: number) {
  // Subtract the whole-frame brightness change (e.g. camera auto-exposure).
  // Count strong local changes so small movements survive spatial averaging.
  let shift = 0;
  for (let i = 0; i < sample.length; i++) shift += sample[i] - reference[i];
  shift /= sample.length;
  const minimum = Math.ceil(sample.length * fraction);
  let count = 0;
  for (let i = 0; i < sample.length; i++) {
    if (Math.abs(sample[i] - reference[i] - shift) >= delta && ++count >= minimum) return true;
  }
  return false;
}

export class MotionGate {
  private lastSentAt = -Infinity;
  private lastCapture = -Infinity;
  private reference?: Uint8Array;

  constructor(private chattiness: Chattiness) {}

  shouldSend(frames: Frame[], nowMs: number): boolean {
    const latest = frames.at(-1);
    if (!latest || latest.capturedAtMs <= this.lastCapture) return false;
    const { lumaDelta, fraction } = settings[this.chattiness];
    const reference = this.reference;
    // Compare every fresh sample with the last sent endpoint. A hand can
    // move and return between endpoints. Ignore old motion in overlapping windows.
    if (reference?.length && nowMs - this.lastSentAt < intervals[this.chattiness] * 1000) {
      const send = frames.some(frame => {
        if (frame.capturedAtMs <= this.lastCapture) return false;
        const sample = frame.signature;
        // Missing or incompatible readback should not suppress narration.
        return !sample || sample.length !== reference.length || changed(reference, sample, lumaDelta, fraction);
      });
      if (!send) return false;
    }
    this.lastSentAt = nowMs;
    this.lastCapture = latest.capturedAtMs;
    this.reference = latest.signature;
    return true;
  }
}
