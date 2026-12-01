/**
 * MainControls — the master OUTPUT gain + Smart Fader toggle, in the titlebar.
 * Mixxx keeps main output out of the channel-strip stack (Deere puts it in the
 * toolbar); doing the same keeps the mixer panel short.
 */

import { MASTER, MasterKeys, InputKeys, microphone } from '@dj/control-bus';
import { useControl, useControlValue } from '../dj-context.js';
import { Knob } from './Knob.js';

export function MainControls(): React.JSX.Element {
  const [smartFader, setSmartFader] = useControl(MASTER, MasterKeys.smartFaderEnabled);
  const sfActive = useControlValue(MASTER, MasterKeys.smartFaderActive) > 0.5;
  const sfTargetBpm = useControlValue(MASTER, MasterKeys.smartFaderTargetBpm);
  const MIC = microphone(1);
  const [talk, setTalk] = useControl(MIC, InputKeys.talkover);
  const micReady = useControlValue(MIC, InputKeys.inputConfigured) > 0.5;
  const micLevel = useControlValue(MIC, InputKeys.vuMeter);

  return (
    <div className="main-controls">
      <button
        className={`smart-icon ${smartFader > 0.5 ? 'active' : ''}`}
        onClick={() => setSmartFader(smartFader > 0.5 ? 0 : 1)}
        title={`Smart Fader: the crossfader blends the two decks' TEMPO, not just volume.${
          sfActive && sfTargetBpm > 0 ? ` Target ${sfTargetBpm.toFixed(0)} BPM.` : ''
        }`}
      >
        🧠
      </button>
      <button
        className={`talk-btn ${talk > 0.5 ? 'active' : ''}`}
        disabled={!micReady}
        onClick={() => setTalk(talk > 0.5 ? 0 : 1)}
        title={micReady ? 'Mic on air (talkover): ducks the music while you talk' : 'Assign a mic in Preferences > Sound Hardware > Inputs'}
        style={{ '--mic-level': `${Math.round(micLevel * 100)}%` } as React.CSSProperties}
      >
        🎤 TALK
      </button>
      <span className="main-label">MAIN</span>
      <Knob group={MASTER} ckey={MasterKeys.gain} label="" min={0} max={5} center={1} size={30} hint="Master output level" />
    </div>
  );
}
