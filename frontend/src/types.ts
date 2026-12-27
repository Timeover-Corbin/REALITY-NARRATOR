export type StyleId = 'deadpan' | 'documentary' | 'bureaucratic' | 'epic' | 'unreliable';
export type Mode = 'live' | 'demo';
export type VisionProvider = 'openai' | 'deepseek';
export type CharacterId = 'grandma' | 'skeptic' | 'butler' | 'sportscaster' | 'advisor';
export type PreviewProvider = 'elevenlabs' | 'kokoro' | 'deepseek';
export type Chattiness = 'quiet' | 'normal' | 'unhinged';
export interface SceneEvent {
  event_type: string;
  event_state: 'start' | 'ongoing' | 'end' | 'reversal' | 'none';
  salience: number;
}
export interface RecentEvent extends SceneEvent {
  observation: string;
  age_seconds: number;
  spoken: boolean;
}
export type Status = 'idle' | 'starting' | 'observing' | 'waiting' | 'analyzing' | 'speaking' | 'cooldown' | 'error';
export interface RuntimeConfig {
  capture: { frame_count: number; sample_fps: number; window_seconds: number; image_width: number; jpeg_quality: number; max_buffer_mb: number; max_frame_gap_seconds: number };
  loop: { cooldown_seconds: number; request_timeout_seconds: number; max_result_age_seconds: number; history_size: number; max_consecutive_errors: number };
  narration: { event_memory: boolean; smart_silence: boolean; chattiness: Chattiness; provider: VisionProvider; character: CharacterId; language: 'zh-CN' | 'en-US'; style_mode: 'random' | 'fixed'; fixed_style: StyleId; style_pool: StyleId[]; max_characters: number };
  audio: { provider: 'browser' | 'openai' | PreviewProvider; deepseek_voice: 'stella' | 'tide'; browser_voice_uri: string; volume: number; speech_rate: number };
}
export interface Frame { id: number; capturedAtMs: number; blob: Blob; signature?: Uint8Array }
export interface Health {
  status: string; demo_available: boolean;
  providers: Record<VisionProvider, { configured: boolean; model: string }>;
  tts: { configured: boolean; model: string; voice: string };
  elevenlabs?: { configured: boolean; model: string; voices: Partial<Record<CharacterId, { configured: boolean }>> };
}
export interface Style { id: StyleId; label: string; description: string }
export interface NarrationResponse extends Partial<SceneEvent> {
  tts_blocked?: boolean;
  batch_id: string; mode: Mode; style: { id: StyleId; label: string };
  vision_provider: VisionProvider | null;
  character?: CharacterId;
  should_speak: boolean; observation: string; narration: string;
  audio_base64: string | null; audio_mime_type: string | null;
  audio_source: 'openai' | PreviewProvider | 'browser' | 'none'; warning: string | null;
  timings: { vision_ms: number; tts_ms: number; total_ms: number };
}
export type SpeechAudio = Pick<NarrationResponse, 'narration' | 'audio_base64' | 'audio_mime_type'>;
export interface VoicePreviewResponse extends SpeechAudio { character: CharacterId; audio_source: PreviewProvider }
export interface BatchRequest {
  batch_id: string; mode: Mode; config: RuntimeConfig;
  frame_timestamps_ms: number[]; recent_events?: RecentEvent[]; recent_narrations: string[]; recent_styles: StyleId[];
}
export interface Transcript extends NarrationResponse { receivedAt: number; capturedAgeSeconds: number; frameCount: number; windowSeconds: number }
