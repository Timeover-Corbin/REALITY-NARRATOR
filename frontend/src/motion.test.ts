import { describe, expect, it, vi } from 'vitest';
import { CameraSampler, FrameBuffer } from './buffer';
import { DEFAULT_CONFIG } from './config';
import { MotionGate } from './motion';
import type { Frame } from './types';

const jpeg = new Blob(['jpeg']);
const still = new Uint8Array(32 * 18).fill(90);
const hand = still.slice().fill(160, 40, 72);
const frame = (time: number, signature?: Uint8Array): Frame => ({ id: time, capturedAtMs: time, blob: jpeg, signature });

describe('local motion filter', () => {
  it.each([
    ['quiet', 30_000], ['normal', 20_000], ['unhinged', 10_000],
  ] as const)('passes the first %s window and periodically rechecks a static scene', (level, interval) => {
    const gate = new MotionGate(level);
    expect(gate.shouldSend([], 0)).toBe(false);
    expect(gate.shouldSend([frame(0, still)], 0)).toBe(true);
    expect(gate.shouldSend([frame(interval - 1, still)], interval - 1)).toBe(false);
    expect(gate.shouldSend([frame(interval, still)], interval)).toBe(true);
    expect(gate.shouldSend([frame(interval, still)], 2 * interval)).toBe(false);
  });

  it('finds a brief gesture even when the hand returns, and skips it in later overlapping windows', () => {
    const gate = new MotionGate('normal');
    gate.shouldSend([frame(0, still)], 0);
    const gesture = [frame(1, hand), frame(2, still)];
    expect(gate.shouldSend(gesture, 2)).toBe(true);
    expect(gate.shouldSend([...gesture, frame(3, still)], 3)).toBe(false);
    expect(gate.shouldSend([frame(4, hand)], 4)).toBe(true);
    expect(gate.shouldSend([frame(5, hand)], 5)).toBe(false);
  });

  it('ignores noise, isolated pixels and uniform exposure changes even at maximum sensitivity', () => {
    const gate = new MotionGate('unhinged');
    gate.shouldSend([frame(0, still)], 0);
    const brighter = still.map((v, i) => v + 40 + i % 9 - 4);
    brighter[8] = 255;
    expect(gate.shouldSend([frame(1, brighter)], 1)).toBe(false);
    expect(gate.shouldSend([frame(2, brighter.slice().fill(40, 10, 16))], 2)).toBe(true);
  });

  it('keeps the last sent reference through gradual changes and resets the recheck timer on motion', () => {
    const gate = new MotionGate('normal');
    gate.shouldSend([frame(0, still)], 0);
    expect(gate.shouldSend([frame(10_000, still.slice().fill(100, 40, 72))], 10_000)).toBe(false);
    const shifted = still.slice().fill(110, 40, 72);
    expect(gate.shouldSend([frame(12_000, shifted)], 12_000)).toBe(true);
    expect(gate.shouldSend([frame(20_000, shifted)], 20_000)).toBe(false);
  });

  it('allows fresh frames with missing or incompatible signatures', () => {
    const gate = new MotionGate('quiet');
    gate.shouldSend([frame(0, still)], 0);
    expect(gate.shouldSend([frame(1), frame(2, still)], 2)).toBe(true);
    expect(gate.shouldSend([frame(1), frame(2, still), frame(3, still)], 3)).toBe(false);
    expect(gate.shouldSend([frame(4, new Uint8Array(2))], 4)).toBe(true);
    expect(gate.shouldSend([frame(5)], 5)).toBe(true);
    expect(gate.shouldSend([frame(6)], 6)).toBe(true);
  });
});

describe('camera thumbnails', () => {
  it.each(['enabled', 'disabled', 'unavailable'])('preserves JPEG capture with motion readback %s', async mode => {
    const getImageData = vi.fn(() => {
      if (mode === 'unavailable') throw new Error('Readback blocked');
      return { data: new Uint8ClampedArray(32 * 18 * 4).fill(90) };
    });
    const createElement = vi.fn(() => ({
      getContext: () => ({ drawImage: vi.fn(), getImageData }),
      toBlob: (callback: BlobCallback) => callback(jpeg),
    }));
    vi.stubGlobal('document', { createElement });
    try {
      const video = { readyState: 2, videoWidth: 1280, videoHeight: 720 } as HTMLVideoElement;
      const buffer = new FrameBuffer(DEFAULT_CONFIG.capture);
      const push = vi.spyOn(buffer, 'push');
      const onError = vi.fn();
      const sampler = new CameraSampler(video, buffer, DEFAULT_CONFIG.capture, onError, mode !== 'disabled');
      sampler.start();
      await Promise.resolve();
      sampler.stop();
      expect(onError).not.toHaveBeenCalled();
      const captured = push.mock.calls[0][0];
      expect(captured.blob).toBe(jpeg);
      expect(captured.signature).toEqual(mode === 'enabled' ? still : undefined);
      expect(getImageData).toHaveBeenCalledTimes(mode === 'disabled' ? 0 : 1);
      expect(buffer.stats(captured.capturedAtMs).bytes).toBe(jpeg.size + (mode === 'enabled' ? 576 : 0));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
