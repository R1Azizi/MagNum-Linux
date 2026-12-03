import { useEffect, useState } from 'react';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Keeps an element mounted during its CSS exit transition so both enter and exit animate smoothly.
 */
export function useAnimatedMount(isOpen: boolean, exitMs = 200) {
  const [mounted, setMounted] = useState<boolean>(isOpen);
  const [visible, setVisible] = useState<boolean>(isOpen);

  useEffect(() => {
    if (prefersReducedMotion()) {
      setMounted(isOpen);
      setVisible(isOpen);
      return;
    }

    if (isOpen) {
      setMounted(true);
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setVisible(true));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    } else {
      setVisible(false);
      const timer = setTimeout(() => setMounted(false), exitMs);
      return () => clearTimeout(timer);
    }
  }, [isOpen, exitMs]);

  return { mounted, visible };
}
