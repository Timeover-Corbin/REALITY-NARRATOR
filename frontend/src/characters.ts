import profiles from '../../backend/prompts/characters.json';
import type { CharacterId, RuntimeConfig } from './types';

interface Character {
  zh: string;
  en: string;
  rate: number;
  pitch: number;
}

export const characters: Record<CharacterId, Character> = {
  grandma: { zh: '毒舌老奶奶', en: 'Brooklyn Grandma', rate: .94, pitch: 1.02 },
  skeptic: { zh: '癫狂怀疑论者', en: 'Hyperactive Skeptic', rate: 1.1, pitch: 1.10 },
  butler: { zh: '英式管家', en: 'British Butler', rate: .9, pitch: .9 },
  sportscaster: { zh: '体育解说员', en: 'Sports Commentator', rate: 1.15, pitch: 1.05 },
  advisor: { zh: '科研导师', en: 'Research Supervisor', rate: .98, pitch: .95 },
};

export function previewLine({ character, language }: RuntimeConfig['narration']): string {
  const profile = profiles.find(item => item.id === character);
  if (!profile) throw new Error('找不到角色试听文本');
  return profile.preview[language];
}

export function selectVoice(available: SpeechSynthesisVoice[], config: RuntimeConfig) {
  const { language, character } = config.narration;
  const locale = language === 'en-US' && character === 'butler' ? 'en-gb' : language.toLowerCase();
  const base = locale.split('-')[0];
  const voices = available.filter(voice => voice.lang.toLowerCase().split(/[-_]/)[0] === base);
  const explicit = config.audio.browser_voice_uri && voices.find(voice => voice.voiceURI === config.audio.browser_voice_uri);
  if (explicit) return explicit;
  // An online accent match should never displace a local voice in automatic mode.
  const local = voices.filter(voice => voice.localService);
  const pool = local.length ? local : voices;
  return pool.find(voice => voice.lang.toLowerCase().replace('_', '-') === locale) ?? pool[0];
}
