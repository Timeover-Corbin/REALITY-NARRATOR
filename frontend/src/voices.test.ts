import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestVoicePreview } from './api';
import { changeRole, saveVoice, cloneConfig, DEFAULT_CONFIG, loadSavedConfig, validateConfig } from './config';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('character preferences', () => {
  it('migrates saved preferences without discarding camera, language or volume choices', () => {
    const saved = cloneConfig(DEFAULT_CONFIG);
    saved.capture.frame_count = 6;
    saved.narration.language = 'zh-CN';
    saved.audio.volume = 0.35;
    const legacy = JSON.parse(JSON.stringify(saved));
    delete legacy.narration.character;
    delete legacy.audio.deepseek_voice;
    legacy.narration.provider = 'openai';
    delete legacy.narration.event_memory;
    delete legacy.narration.smart_silence;
    delete legacy.narration.chattiness;
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(legacy) });
    const migrated = loadSavedConfig();
    expect(migrated.narration).toMatchObject({ provider: 'openai', character: 'grandma', event_memory: true, smart_silence: true, chattiness: 'normal' });
    expect(migrated.narration.language).toBe('zh-CN');
    expect(migrated.capture.frame_count).toBe(6);
    expect(migrated.audio.deepseek_voice).toBe('stella');
    expect(migrated.audio.volume).toBe(0.35);
  });
  it('rejects unknown characters', () => {
    const config = cloneConfig(DEFAULT_CONFIG);
    Object.assign(config.narration, { character: 'unknown' });
    expect(validateConfig(config)).toContain('不支持的旁白角色');
  });
});

describe('ElevenLabs preview', () => {
  const sample = { character: 'skeptic', narration: 'You with the mug.', audio_base64: 'UklGRg==', audio_mime_type: 'audio/wav', audio_source: 'elevenlabs' };
  it('sends only the selected character and language to the local backend', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(sample)));
    vi.stubGlobal('fetch', fetch);
    expect(await requestVoicePreview('skeptic', 'en-US', new AbortController().signal)).toEqual(sample);
    const [url, options] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/voices/preview');
    expect(JSON.parse(options.body as string)).toEqual({ character: 'skeptic', language: 'en-US' });
    expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
  });
  it('rejects mismatched voices instead of playing an unexpected preview', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...sample, character: 'grandma' }))));
    await expect(requestVoicePreview('skeptic', 'en-US', new AbortController().signal)).rejects.toThrow('无效音频');
  });
  it('reports account errors without substituting browser speech', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'Voice access denied' }), { status: 502 })));
    await expect(requestVoicePreview('skeptic', 'en-US', new AbortController().signal)).rejects.toThrow('Voice access denied');
  });
  it('cancels an in-flight preview when stopped', async () => {
    let requestSignal!: AbortSignal;
    vi.stubGlobal('fetch', vi.fn((_url, options: RequestInit) => new Promise((_resolve, reject) => {
      requestSignal = options.signal as AbortSignal;
      requestSignal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
    })));
    const controller = new AbortController();
    const request = requestVoicePreview('skeptic', 'en-US', controller.signal);
    const rejected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(requestSignal.aborted).toBe(true);
  });
  it('times out a stalled preview', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_url, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    })));
    const rejected = expect(requestVoicePreview('grandma', 'zh-CN', new AbortController().signal)).rejects.toThrow('声音试听请求超时');
    await vi.advanceTimersByTimeAsync(50000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('per-character audio', () => {
  it('preserves voice choices independently across languages and roles', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) });
    const config = cloneConfig(DEFAULT_CONFIG);
    config.audio.browser_voice_uri = 'voice-a';
    saveVoice(config);
    const zh = changeRole(config, 'grandma', 'zh-CN');
    expect(zh.audio.browser_voice_uri).toBe('');
    zh.audio.browser_voice_uri = 'voice-b';
    saveVoice(zh);
    zh.audio.provider = 'elevenlabs';
    const advisor = changeRole(zh, 'advisor', 'zh-CN');
    expect(advisor.audio).toMatchObject({ browser_voice_uri: '', provider: 'browser' });
    expect(changeRole(advisor, 'grandma', 'zh-CN').audio.browser_voice_uri).toBe('voice-b');
    expect(changeRole(advisor, 'grandma', 'en-US').audio.browser_voice_uri).toBe('voice-a');
  });
  it('sends only the selected DeepSeek voice and fixed sample identifiers to the backend', async () => {
    const reply = { character: 'advisor', narration: 'Hello.', audio_base64: 'UklGRg==', audio_mime_type: 'audio/wav', audio_source: 'deepseek' };
    const mock = vi.fn(async (_url: string, options: RequestInit) => {
      expect(JSON.parse(options.body as string)).toEqual({ provider: 'deepseek', deepseek_voice: 'tide', language: 'zh-CN', character: 'advisor' });
      return new Response(JSON.stringify(reply));
    });
    vi.stubGlobal('fetch', mock);
    await expect(requestVoicePreview('advisor', 'zh-CN', new AbortController().signal, 'deepseek', 'tide')).resolves.toEqual(reply);
    expect(mock).toHaveBeenCalledOnce();
  });
  it('requests Kokoro explicitly and rejects audio from any other source', async () => {
    const reply = { character: 'butler', narration: 'Very good.', audio_base64: 'UklGRg==', audio_mime_type: 'audio/wav', audio_source: 'kokoro' };
    const mock = vi.fn(async (_url: string, options: RequestInit) => {
      expect(JSON.parse(options.body as string)).toEqual({ provider: 'kokoro', language: 'en-US', character: 'butler' });
      return new Response(JSON.stringify(reply));
    });
    vi.stubGlobal('fetch', mock);
    const preview = () => requestVoicePreview('butler', 'en-US', new AbortController().signal, 'kokoro');
    await expect(preview()).resolves.toEqual(reply);
    reply.audio_source = 'elevenlabs';
    await expect(preview()).rejects.toThrow('无效音频');
  });
});
