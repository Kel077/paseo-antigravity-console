export interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowSize {
  width: number;
  height: number;
}

export interface PopoverRect {
  left: number;
  bottom: number;
  width: number;
  maxHeight: number;
}

const EDGE_MARGIN = 8;

/**
 * Computes wide-screen popover placement anchored above the toolbar trigger:
 * - Bottom edge sits 8px above `anchor.y`
 * - Left edge aligns with `anchor.x`, pulling back right-aligned if it would overflow the window right edge
 * - `maxHeight` equals `anchor.y - 16` (clamped to >= 0)
 */
export function computePopoverRect(
  anchor: AnchorRect,
  windowSize: WindowSize,
  preferredWidth: number,
): PopoverRect {
  const maxWidth = Math.max(0, windowSize.width - EDGE_MARGIN * 2);
  const width = Math.min(preferredWidth, maxWidth);
  const maxLeft = Math.max(EDGE_MARGIN, windowSize.width - EDGE_MARGIN - width);
  let left: number;
  if (anchor.x + width <= windowSize.width - EDGE_MARGIN) {
    left = Math.max(EDGE_MARGIN, anchor.x);
  } else {
    const rightAligned = anchor.x + anchor.width - width;
    left = Math.max(EDGE_MARGIN, Math.min(rightAligned, maxLeft));
  }
  const bottom = Math.max(EDGE_MARGIN, windowSize.height - anchor.y + EDGE_MARGIN);
  const maxHeight = Math.max(0, anchor.y - EDGE_MARGIN * 2);
  return { left, bottom, width, maxHeight };
}

export function isSheetLayout(layout: { compact: boolean; platform: "ios" | "android" | "web" }): boolean {
  return layout.compact || layout.platform === "ios" || layout.platform === "android";
}
