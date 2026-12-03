import React, { useEffect, useRef, useState } from 'react';

export const MotionCheckMark: React.FC<{ size?: number }> = ({ size = 11 }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
    <path
      className="mg-check-path"
      d="M3 8.5 L6.5 12 L13 4.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

interface MotionToggleProps {
  on: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  color?: string;
  rgb?: string;
  disabled?: boolean;
}

export const MotionToggle: React.FC<MotionToggleProps> = ({
  on,
  onChange,
  label,
  color = 'var(--accent-green)',
  rgb = '16, 185, 129',
  disabled = false
}) => {
  const [ping, setPing] = useState(0);
  const prev = useRef(on);

  useEffect(() => {
    if (on && !prev.current) setPing(Date.now());
    prev.current = on;
  }, [on]);

  return (
    <button
      type="button"
      dir="ltr"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      className={`mg-toggle ${on ? 'on' : ''}`}
      style={{ '--pc': color, '--pc-rgb': rgb } as React.CSSProperties}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(!on);
      }}
    >
      {ping > 0 && <span key={ping} className="mg-toggle-ping" />}
      <span className="mg-toggle-knob">
        <MotionCheckMark size={10} />
      </span>
    </button>
  );
};

interface MotionSegmentedProps<T extends string> {
  value: T;
  options: readonly T[];
  onChange: (v: T) => void;
  labels: Record<T, string>;
  color?: string;
  rgb?: string;
  compact?: boolean;
  minWidth?: number;
}

export function MotionSegmented<T extends string>({
  value,
  options,
  onChange,
  labels,
  color = 'var(--accent-green)',
  rgb = '16, 185, 129',
  compact = false,
  minWidth
}: MotionSegmentedProps<T>) {
  const idx = Math.max(0, options.indexOf(value));
  return (
    <div
      className={`mg-seg ${compact ? 'is-compact' : ''}`}
      style={{
        '--pc': color,
        '--pc-rgb': rgb,
        '--seg-i': idx,
        '--seg-n': options.length,
        ...(minWidth ? { minWidth } : {})
      } as React.CSSProperties}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="mg-seg-thumb" />
      {options.map((opt) => (
        <button
          key={opt}
          type="button"
          className={value === opt ? 'active' : ''}
          aria-pressed={value === opt}
          onClick={() => onChange(opt)}
        >
          {labels[opt]}
        </button>
      ))}
    </div>
  );
}
