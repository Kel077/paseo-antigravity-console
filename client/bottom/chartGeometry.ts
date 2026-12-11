import type { CallSample } from "../../shared/contracts";

export interface ChartPoint {
  x: number;
  y: number;
  value: number;
}

export interface ChartSegment {
  left: number;
  top: number;
  length: number;
  angleDeg: number;
  mx: number;
  my: number;
}

export interface DualChartLayout {
  gridYs: readonly number[];
  speedPoints: readonly ChartPoint[];
  speedSegments: readonly ChartSegment[];
  cachePoints: readonly ChartPoint[];
  cacheSegments: readonly ChartSegment[];
}

export function computeSegment(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness = 2,
): ChartSegment {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  return {
    left: mx - length / 2,
    top: my - thickness / 2,
    length,
    angleDeg,
    mx,
    my,
  };
}

function buildSegments(points: readonly ChartPoint[], thickness: number): ChartSegment[] {
  if (points.length <= 1) return [];
  const segments: ChartSegment[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    segments.push(computeSegment(a.x, a.y, b.x, b.y, thickness));
  }
  return segments;
}

export function computeSpeedBounds(values: readonly number[]): { min: number; max: number } {
  if (values.length === 0) return { min: 0, max: 100 };
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin;
  const pad = span > 0 ? span * 0.15 : Math.max(10, rawMax * 0.2);
  return {
    min: Math.max(0, rawMin - pad),
    max: rawMax + pad,
  };
}

export function buildDualChartLayout(
  samples: readonly CallSample[],
  width: number,
  height: number,
  options?: {
    xPad?: number;
    yPad?: number;
    speedThickness?: number;
    cacheThickness?: number;
  },
): DualChartLayout {
  const xPad = options?.xPad ?? 6;
  const yPad = options?.yPad ?? 8;
  const speedThickness = options?.speedThickness ?? 2;
  const cacheThickness = options?.cacheThickness ?? 2;

  const yTop = yPad;
  const yBot = Math.max(yTop + 1, height - yPad);
  const usableHeight = yBot - yTop;
  const gridYs = [0.25, 0.5, 0.75].map((fraction) => yTop + usableHeight * fraction);

  if (width <= 0 || samples.length === 0) {
    return {
      gridYs,
      speedPoints: [],
      speedSegments: [],
      cachePoints: [],
      cacheSegments: [],
    };
  }

  const xLeft = Math.min(xPad, width / 2);
  const xRight = Math.max(xLeft, width - xPad);
  const n = samples.length;
  const xForIndex = (index: number) =>
    n === 1 ? width / 2 : xLeft + (index / (n - 1)) * (xRight - xLeft);

  const validTps = samples
    .map((sample) => sample.tps)
    .filter((value): value is number => value !== null);
  const bounds = computeSpeedBounds(validTps);
  const speedSpan = Math.max(1e-6, bounds.max - bounds.min);

  const speedPoints: ChartPoint[] = [];
  const cachePoints: ChartPoint[] = [];

  for (let i = 0; i < n; i += 1) {
    const sample = samples[i]!;
    const x = xForIndex(i);
    if (sample.tps !== null) {
      const normalized = (sample.tps - bounds.min) / speedSpan;
      const y = yBot - Math.max(0, Math.min(1, normalized)) * usableHeight;
      speedPoints.push({ x, y, value: sample.tps });
    }
    if (sample.cacheHit !== null) {
      const clamped = Math.max(0, Math.min(1, sample.cacheHit));
      const y = yBot - clamped * usableHeight;
      cachePoints.push({ x, y, value: clamped });
    }
  }

  return {
    gridYs,
    speedPoints,
    speedSegments: buildSegments(speedPoints, speedThickness),
    cachePoints,
    cacheSegments: buildSegments(cachePoints, cacheThickness),
  };
}
