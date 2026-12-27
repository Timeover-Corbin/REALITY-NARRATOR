import { createTranslator, type UiLanguage } from './i18n';
import { intervals } from './motion';
import type { Chattiness, RuntimeConfig } from './types';

type Narration = RuntimeConfig['narration'];
interface Props {
  config: RuntimeConfig;
  disabled: boolean;
  language: UiLanguage;
  change(fields: Partial<Narration>): void;
}

const levels: Chattiness[] = ['quiet', 'normal', 'unhinged'];

export function CadenceControls({ config, disabled, language, change }: Props) {
  const t = createTranslator(language);
  const { chattiness, smart_silence, event_memory } = config.narration;
  const allowHistory = config.loop.history_size > 0;
  return <fieldset className="cadence" disabled={disabled}>
    <legend>{t('cadence')}</legend>
    <div className="level-picker">
      {levels.map(level => <label key={level}>
        <input type="radio" name="cadence" checked={chattiness === level} onChange={() => change({ chattiness: level })}/>
        <span>{t(level)}</span>
      </label>)}
    </div>
    <p className="field-note">{t(`level_${chattiness}`)}</p>
    <label className="cadence-toggle">
      <input type="checkbox" checked={smart_silence} onChange={e => change({ smart_silence: e.target.checked })}/>
      {t('smartSilence')}
    </label>
    <p className="field-note">{smart_silence
      ? t('silenceNote', { seconds: intervals[chattiness] }) : t('silenceOff')}</p>
    <label className="cadence-toggle">
      <input type="checkbox" checked={event_memory && allowHistory} disabled={!allowHistory}
        onChange={e => change({ event_memory: e.target.checked })}/>
      {t('eventMemory')}
    </label>
    <p className="field-note">{t(!allowHistory ? 'memoryDisabled' : event_memory ? 'memoryNote' : 'memoryOff')}</p>
  </fieldset>;
}
