import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameBuffer } from './buffer';
import { cloneConfig, DEFAULT_CONFIG } from './config';
import { SessionMemory } from './memory';
import { NarratorEngine } from './engine';
import type { BatchRequest, NarrationResponse } from './types';

const event: NarrationResponse = {
  batch_id: 'session', mode: 'live', vision_provider: 'deepseek', style: { id: 'deadpan', label: 'dry' },
  observation: 'Phone face down', narration: 'Sentenced to life.', should_speak: true,
  event_type: 'phone', event_state: 'start', salience: 2,
  audio_source: 'browser', audio_base64: null, audio_mime_type: null, warning: null,
  timings: { vision_ms: 50, tts_ms: 0, total_ms: 50 },
};

describe('short-term memory', () => {
  it('keeps silent observations available for reversals, with no fabricated speech', () => {
    const memory = new SessionMemory(DEFAULT_CONFIG);
    memory.remember(event, 1000, false);
    memory.remember({ ...event, observation: 'Phone back up', event_state: 'reversal', narration: 'Appeal granted.' }, 5000, true);
    const ctx = memory.context(9000);
    expect(ctx.recent_events.map(e => [e.event_state, e.age_seconds, e.spoken])).toEqual([['start', 8, false], ['reversal', 4, true]]);
    expect(ctx.recent_narrations).toEqual(['Appeal granted.']);
    expect(memory.context(61001).recent_events).toHaveLength(1);
    expect(memory.context(65001)).toEqual({ recent_events: [], recent_narrations: [], recent_styles: [] });
  });
  it('coalesces a continued observation without losing the original spoken setup', () => {
    const memory = new SessionMemory(DEFAULT_CONFIG);
    memory.remember(event, 0, true);
    for (let i = 1; i <= 15; i++) memory.remember({ ...event, event_state: 'ongoing' }, i * 1000, false);
    expect(memory.context(20000).recent_events.map(e => [e.age_seconds, e.spoken])).toEqual([[20, true], [5, false]]);
    memory.clear();
    expect(memory.context(20000).recent_events).toEqual([]);
    expect(memory.context(20000).recent_narrations).toEqual([]);
  });
  it('bounds memory without breaking Unicode or retaining media', () => {
    const memory = new SessionMemory(DEFAULT_CONFIG);
    for (let i = 0; i < 12; i++) memory.remember({ ...event, observation: '📱'.repeat(200), audio_base64: 'sentinel' }, i, true);
    const ctx = memory.context(100);
    expect(ctx.recent_events).toHaveLength(8);
    expect(ctx.recent_events[0].observation).toBe('📱'.repeat(160));
    expect(ctx.recent_narrations).toHaveLength(DEFAULT_CONFIG.loop.history_size);
    expect(JSON.stringify(ctx)).not.toContain('sentinel');
  });
  it('honors both the event switch and a zero history size', () => {
    const config = cloneConfig(DEFAULT_CONFIG);
    config.narration.event_memory = false;
    const memory = new SessionMemory(config);
    memory.remember(event, 500, true);
    expect(memory.context(1000).recent_events).toEqual([]);
    expect(memory.context(1000).recent_narrations).toHaveLength(1);
    config.narration.event_memory = true;
    config.loop.history_size = 0;
    const disabled = new SessionMemory(config);
    disabled.remember(event, 500, true);
    expect(disabled.context(1000)).toEqual({ recent_events: [], recent_narrations: [], recent_styles: [] });
  });
});

afterEach(() => vi.useRealTimers());

function scene() {
  vi.useFakeTimers();
  const config = cloneConfig(DEFAULT_CONFIG);
  const buffer = new FrameBuffer(config.capture);
  const origin = Date.now();
  const now = () => 6000 + Date.now() - origin;
  const signature = new Uint8Array(576).fill(30);
  const push = (at: number) => buffer.push({ id: at, capturedAtMs: at, blob: new Blob(['jpeg']), signature: signature.slice() });
  for (let i = 0; i <= 18; i++) push(i * 1000 / 3);
  const timer = setInterval(() => push(now()), 333);
  const calls: BatchRequest[] = [];
  const speaker = { play: vi.fn(async () => {}), stop: vi.fn() };
  const callbacks = { onStatus: vi.fn(), onResult: vi.fn(), onWarning: vi.fn(), onFatal: vi.fn() };
  const run = (handler: (n: number) => Promise<Partial<NarrationResponse>>, mode: 'live' | 'demo' = 'live') => {
    const engine = new NarratorEngine(buffer, config, mode, speaker, callbacks, async m => {
      calls.push(m);
      return { ...event, mode, batch_id: m.batch_id, ...await handler(calls.length) };
    }, now);
    engine.start();
    return async () => { clearInterval(timer); engine.stop(); await engine.done; };
  };
  return { config, run, signature, calls, speaker, callbacks };
}

describe('camera loop with simulated time and fixed responses', () => {
  it.each([[true, 3], [false, 30]] as const)('one minute with smart silence set to %s submits %s batches', async (enabled, total) => {
    const { config, run, calls, speaker } = scene();
    config.narration.smart_silence = enabled;
    const stop = run(async () => {
      await new Promise(resolve => setTimeout(resolve, 1000));
      return { should_speak: false, narration: '', event_type: 'none', event_state: 'none', salience: 0 };
    });
    await vi.advanceTimersByTimeAsync(59999);
    await stop();
    expect(calls).toHaveLength(total);
    expect(speaker.play).not.toHaveBeenCalled();
  });
  it('wakes early on motion, links unseen setups, and only counts audio after playback', async () => {
    const { run, calls, signature, speaker, callbacks } = scene();
    const stop = run(async n => n === 1 ? { should_speak: false, narration: '' } : { event_state: 'reversal' });
    await vi.advanceTimersByTimeAsync(3500);
    expect(calls).toHaveLength(1);
    expect(callbacks.onStatus).toHaveBeenLastCalledWith('waiting');
    signature.fill(180, 40, 100);
    await vi.advanceTimersByTimeAsync(1800);
    expect(calls).toHaveLength(2);
    expect(calls[1].recent_events?.[0]).toMatchObject({ spoken: false, observation: event.observation });
    expect(calls[1].recent_narrations).toEqual([]);
    expect(speaker.play).toHaveBeenCalledOnce();
    signature.fill(30);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls[2].recent_events?.[1]).toMatchObject({ spoken: true, event_state: 'reversal' });
    expect(calls[2].recent_narrations).toEqual([event.narration]);
    await stop();
  });
  it('stops repeated stale results without adding them to memory', async () => {
    const { config, run, calls, callbacks, speaker } = scene();
    config.loop.max_result_age_seconds = 5;
    const stop = run(async () => { await new Promise(resolve => setTimeout(resolve, 8000)); return {}; });
    await vi.advanceTimersByTimeAsync(45000);
    expect(calls).toHaveLength(config.loop.max_consecutive_errors);
    expect(calls.every(call => !call.recent_events?.length)).toBe(true);
    expect(callbacks.onResult).not.toHaveBeenCalled();
    expect(callbacks.onFatal).toHaveBeenCalledOnce();
    expect(speaker.play).not.toHaveBeenCalled();
    await stop();
  });
  it('uses a session-only browser fallback after a blocked voice', async () => {
    const { config, run, calls } = scene();
    config.audio.provider = 'elevenlabs';
    config.narration.smart_silence = false;
    const stop = run(async () => ({ tts_blocked: true }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls.map(call => call.config.audio.provider)).toEqual(['elevenlabs', 'browser']);
    expect(config.audio.provider).toBe('elevenlabs');
    await stop();
  });
  it('does not gate demo batches or remember them as real events', async () => {
    const { run, calls } = scene();
    const stop = run(async () => ({}), 'demo');
    await vi.advanceTimersByTimeAsync(2500);
    await stop();
    expect(calls).toHaveLength(3);
    expect(calls[2].recent_events).toEqual([]);
  });
});
