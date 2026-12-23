'use client';

import { useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useReportWebVitals } from 'next/web-vitals';
import { sendWebVital, shouldSample } from '@/lib/webVitals';

/**
 * Reports LCP, INP, CLS, FCP and TTFB for a sampled share of production page
 * loads. Renders nothing. The sampling decision is made once per page load.
 */
export function WebVitalsReporter() {
  const pathname = usePathname();
  const sampled = useRef<boolean | null>(null);

  useReportWebVitals((metric) => {
    if (process.env.NODE_ENV !== 'production') return;
    if (sampled.current === null) sampled.current = shouldSample();
    if (!sampled.current) return;
    sendWebVital({ name: metric.name, value: metric.value }, pathname);
  });

  return null;
}
