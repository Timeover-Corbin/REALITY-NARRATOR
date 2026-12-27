import type { NarrationResponse, RecentEvent, RuntimeConfig, StyleId } from './types';

const LIFETIME_MS = 60_000;
const EVENT_LIMIT = 8;

type Seen = Omit<RecentEvent, 'age_seconds'> & { at: number };
type Spoken = { at: number; line: string; style: StyleId };

// One instance per engine. No camera data, audio, device storage or server session.
export class SessionMemory {
  private events: Seen[] = [];
  private lines: Spoken[] = [];

  constructor(private config: RuntimeConfig) {}

  private prune(now: number) {
    this.events = this.events.filter(event => now - event.at <= LIFETIME_MS);
    this.lines = this.lines.filter(line => now - line.at <= LIFETIME_MS);
  }

  context(now: number) {
    this.prune(now);
    return {
      recent_events: this.events.map(({ at, ...event }) => ({
        ...event, age_seconds: Math.max(0, Math.round((now - at) / 100) / 10),
      })),
      recent_narrations: this.lines.map(item => item.line),
      recent_styles: this.lines.map(item => item.style),
    };
  }

  // The original capture time determines expiry, even for slow API or TTS responses.
  remember(result: NarrationResponse, at: number, spoken: boolean) {
    const limit = this.config.loop.history_size;
    if (!limit) return;
    this.prune(at);
    if (spoken) {
      this.lines.push({ at, line: result.narration, style: result.style.id });
      this.lines = this.lines.slice(-limit);
    }
    const { event_type, event_state, salience } = result;
    if (result.mode !== 'live' || !this.config.narration.event_memory || !event_type || event_type === 'none'
      || !event_state || event_state === 'none' || salience === undefined || !result.observation.trim()) return;
    const last = this.events.at(-1);
    // Preserve the setup of a joke when the action runs through many windows.
    if (event_state === 'ongoing' && !spoken && last?.event_type === event_type
      && last.event_state === 'ongoing' && !last.spoken) this.events.pop();
    this.events.push({ at, spoken, event_type, event_state, salience,
      observation: Array.from(result.observation.trim()).slice(0, 160).join('') });
    this.events = this.events.slice(-EVENT_LIMIT);
  }

  clear() { this.events = []; this.lines = []; }
}
