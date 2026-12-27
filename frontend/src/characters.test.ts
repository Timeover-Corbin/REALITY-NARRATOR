import { describe, expect, it } from 'vitest';
import profiles from '../../backend/prompts/characters.json';
import { characters, previewLine, selectVoice } from './characters';
import { cloneConfig, DEFAULT_CONFIG } from './config';
import type { CharacterId } from './types';

const voice = (lang: string, localService = true) =>
  ({ lang, localService, voiceURI: 'test-' + lang }) as SpeechSynthesisVoice;

describe('character presets', () => {
  it('matches every backend character and has distinct previews in both languages', () => {
    const roles = Object.keys(characters) as CharacterId[];
    expect(profiles.map(item => item.id).sort()).toEqual([...roles].sort());
    for (const language of ['en-US', 'zh-CN'] as const) {
      const samples = roles.map(character => previewLine({ ...DEFAULT_CONFIG.narration, character, language }));
      expect(samples.every(line => line.trim().length > 0)).toBe(true);
      expect(new Set(samples).size).toBe(roles.length);
    }
  });

  it('prefers a local English voice over an online British accent, unless explicitly selected', () => {
    const config = cloneConfig(DEFAULT_CONFIG);
    config.narration.character = 'butler';
    config.narration.language = 'en-US';
    const us = voice('en-US'), uk = voice('en-GB'), online = voice('en-GB', false);
    expect(selectVoice([us, uk], config)).toBe(uk);
    expect(selectVoice([online, us], config)).toBe(us);
    config.audio.browser_voice_uri = online.voiceURI;
    expect(selectVoice([us, online], config)).toBe(online);
    config.narration.language = 'zh-CN';
    expect(selectVoice([us, online], config)).toBeUndefined();
  });
});
