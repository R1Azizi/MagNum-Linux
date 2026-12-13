import React, { useEffect, useRef, useState } from 'react';
import { Sparkles, Brain } from 'lucide-react';
import { ModelProvider, ZaiThinkingLevel } from '../../types';
import { Language, translations } from '../../i18n/translations';
import { MotionSegmented } from '../shared/MotionControls';
import { Tooltip } from '../shared/Tooltip';

interface ThinkingModeButtonProps {
  provider?: ModelProvider;
  isDeepThink?: boolean;
  onToggleDeepThink?: () => void;
  geminiThinking?: 'low' | 'medium' | 'high';
  onCycleThinking?: () => void;
  onSelectGeminiThinking?: (level: 'low' | 'medium' | 'high') => void;
  zaiThinking?: ZaiThinkingLevel;
  onCycleZaiThinking?: () => void;
  onSelectZaiThinking?: (level: ZaiThinkingLevel) => void;
  chatgptThink?: boolean;
  onToggleChatgptThink?: () => void;
  lang?: Language;
}

export const ThinkingModeButton: React.FC<ThinkingModeButtonProps> = ({
  provider = 'deepseek',
  isDeepThink = false,
  onToggleDeepThink,
  geminiThinking = 'medium',
  onCycleThinking,
  onSelectGeminiThinking,
  zaiThinking = 'high',
  onCycleZaiThinking,
  onSelectZaiThinking,
  chatgptThink = true,
  onToggleChatgptThink,
  lang = 'en'
}) => {
  const t = translations[lang];
  const isFa = lang === 'fa';
  const [burstKey, setBurstKey] = useState(0);
  const prevState = useRef<string>('');

  const stateToken =
    provider === 'deepseek' ? `ds:${isDeepThink}`
    : provider === 'chatgpt' ? `cg:${chatgptThink}`
    : provider === 'gemini' ? `gm:${geminiThinking}`
    : `za:${zaiThinking}`;

  useEffect(() => {
    if (prevState.current && prevState.current !== stateToken) {
      if (
        (provider === 'deepseek' && isDeepThink) ||
        (provider === 'chatgpt' && chatgptThink) ||
        provider === 'gemini' ||
        provider === 'zai'
      ) {
        setBurstKey(Date.now());
      }
    }
    prevState.current = stateToken;
  }, [stateToken, provider, isDeepThink, chatgptThink]);

  if (provider === 'deepseek') {
    if (!onToggleDeepThink) return null;
    return (
      <Tooltip content={isDeepThink ? t.deepThinkOn : t.deepThinkOff} position="top">
      <button
        type="button"
        onClick={onToggleDeepThink}
        className={`mg-think-pill ${isDeepThink ? 'is-on' : ''}`}
        style={{ '--pc': '#4d6bfe', '--pc-rgb': '77, 107, 254' } as React.CSSProperties}
      >
        {burstKey > 0 && <span key={`b-${burstKey}`} className="mg-burst" />}
        {burstKey > 0 && isDeepThink && (
          <span className="mg-shine-clip"><span key={`s-${burstKey}`} className="mg-shine" /></span>
        )}
        <span key={`i-${isDeepThink}`} className={isDeepThink ? 'mg-pop' : ''} style={{ display: 'inline-flex' }}>
          <Sparkles size={11} />
        </span>
        <span>DeepThink</span>
        <span className="mg-think-pill-dot" />
      </button>
      </Tooltip>
    );
  }

  if (provider === 'chatgpt') {
    if (!onToggleChatgptThink) return null;
    return (
      <Tooltip content={chatgptThink ? t.chatgptThinkOn : t.chatgptThinkOff} position="top">
      <button
        type="button"
        onClick={onToggleChatgptThink}
        className={`mg-think-pill ${chatgptThink ? 'is-on' : ''}`}
        style={{ '--pc': '#10a37f', '--pc-rgb': '16, 163, 127' } as React.CSSProperties}
      >
        {burstKey > 0 && <span key={`b-${burstKey}`} className="mg-burst" />}
        {burstKey > 0 && chatgptThink && (
          <span className="mg-shine-clip"><span key={`s-${burstKey}`} className="mg-shine" /></span>
        )}
        <span key={`i-${chatgptThink}`} className={chatgptThink ? 'mg-pop' : ''} style={{ display: 'inline-flex' }}>
          <Brain size={11} />
        </span>
        <span>Think</span>
        <span className="mg-think-pill-dot" />
      </button>
      </Tooltip>
    );
  }

  if (provider === 'gemini') {
    const levels = ['low', 'medium', 'high'] as const;
    const labels: Record<'low' | 'medium' | 'high', string> = isFa
      ? { low: 'کم', medium: 'متوسط', high: 'زیاد' }
      : { low: 'Low', medium: 'Med', high: 'High' };

    return (
      <Tooltip content={t.geminiThinkTip(geminiThinking)} position="top">
      <div
        className="mg-think-seg-wrap"
        style={{ '--pc': '#4285f4', '--pc-rgb': '66, 133, 244' } as React.CSSProperties}
      >
        {burstKey > 0 && <span key={`b-${burstKey}`} className="mg-burst" />}
        <span
          key={`g-${geminiThinking}`}
          className={burstKey > 0 ? 'mg-pop' : ''}
          style={{ display: 'inline-flex', color: '#4285f4' }}
        >
          <Sparkles size={11} />
        </span>
        <MotionSegmented
          compact
          value={geminiThinking}
          options={levels}
          labels={labels}
          color="#4285f4"
          rgb="66, 133, 244"
          onChange={(lv) => {
            if (onSelectGeminiThinking) onSelectGeminiThinking(lv);
            else if (onCycleThinking && lv !== geminiThinking) onCycleThinking();
          }}
        />
      </div>
      </Tooltip>
    );
  }

  // Z.ai
  const zLevels = ['low', 'high', 'max'] as const;
  const zLabels: Record<ZaiThinkingLevel, string> = isFa
    ? { low: 'کم', high: 'زیاد', max: 'حداکثر' }
    : { low: 'Low', high: 'High', max: 'Max' };

  return (
    <Tooltip content={t.zaiThinkTip(zaiThinking)} position="top">
    <div title={t.zaiThinkTip(zaiThinking)}
      className="mg-think-seg-wrap"
      style={{ '--pc': '#8b5cf6', '--pc-rgb': '139, 92, 246' } as React.CSSProperties}
    >
      {burstKey > 0 && <span key={`b-${burstKey}`} className="mg-burst" />}
      <span
        key={`z-${zaiThinking}`}
        className={burstKey > 0 ? 'mg-pop' : ''}
        style={{ display: 'inline-flex', color: '#8b5cf6' }}
      >
        <Sparkles size={11} />
      </span>
      <MotionSegmented
        compact
        value={zaiThinking}
        options={zLevels}
        labels={zLabels}
        color="#8b5cf6"
        rgb="139, 92, 246"
        onChange={(lv) => {
          if (onSelectZaiThinking) onSelectZaiThinking(lv);
          else if (onCycleZaiThinking && lv !== zaiThinking) onCycleZaiThinking();
        }}
      />
    </div>
    </Tooltip>
  );
};
