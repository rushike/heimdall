import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  Filler,
  LineController,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
} from 'chart.js';
import type { SeriesKey } from './types';

// Tree-shaken Chart.js registration — only controllers, scales & plugins we use
Chart.register(
  LineController,
  BarController,
  LineElement,
  PointElement,
  BarElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Filler,
);

export { Chart };

export interface SeriesMeta {
  key: SeriesKey;
  field: 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'reasoning_tokens';
  label: string;
  cssVar: string;
  axis: 'left' | 'right';
}

export const SERIES_META: SeriesMeta[] = [
  { key: 'input', field: 'input_tokens', label: 'Input', cssVar: '--series-input', axis: 'left' },
  { key: 'cache', field: 'cache_read_tokens', label: 'Cache Read', cssVar: '--series-cache', axis: 'left' },
  { key: 'output', field: 'output_tokens', label: 'Output', cssVar: '--series-output', axis: 'right' },
  { key: 'reasoning', field: 'reasoning_tokens', label: 'Reasoning', cssVar: '--series-reasoning', axis: 'right' },
];

export interface ThemeChartColors {
  text: string;
  muted: string;
  grid: string;
  surface: string;
  border: string;
  axisLeft: string;
  axisRight: string;
  series: Record<SeriesKey, string>;
}

export function readThemeChartColors(): ThemeChartColors {
  const s = getComputedStyle(document.documentElement);
  const get = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
  return {
    text: get('--text', '#e6edf7'),
    muted: get('--muted', '#8b9bb4'),
    grid: get('--chart-grid', 'rgba(139,155,180,0.14)'),
    surface: get('--surface', '#121826'),
    border: get('--border', '#263147'),
    axisLeft: get('--axis-left', '#60a5fa'),
    axisRight: get('--axis-right', '#fbbf24'),
    series: {
      input: get('--series-input', '#3b82f6'),
      cache: get('--series-cache', '#22d3ee'),
      output: get('--series-output', '#f59e0b'),
      reasoning: get('--series-reasoning', '#fb7185'),
    },
  };
}
