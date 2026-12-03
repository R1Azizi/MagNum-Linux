import React from 'react';
import { useAnimatedMount } from '../../hooks/useAnimatedMount';

interface CollapsibleBlockProps {
  open: boolean;
  durationMs?: number;
  children: React.ReactNode;
}

export const CollapsibleBlock: React.FC<CollapsibleBlockProps> = ({
  open,
  durationMs = 220,
  children
}) => {
  const { mounted, visible } = useAnimatedMount(open, durationMs);
  if (!mounted) return null;

  return (
    <div className="mg-accordion" data-open={visible ? 'true' : 'false'}>
      <div className="mg-accordion-inner">{children}</div>
    </div>
  );
};
