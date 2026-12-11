const WIDE_CHAR = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;

function textWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const char of text) width += WIDE_CHAR.test(char) ? fontSize : fontSize * 0.56;
  return width;
}

/**
 * Whether the reset and pace labels fit on one caption line. When they do not, the meter keeps
 * only its vertical pace marker instead of crowding the reset text.
 */
export function inlinePaceFits(left: string, pace: string, width: number, fontSize: number): boolean {
  if (width <= 0) return false;
  return textWidth(left.trim(), fontSize) + textWidth(pace, fontSize) + 6 <= width;
}
