/**
 * Layout helpers for the dependency views. Pure functions, no DOM.
 */

/** Shortens `text` to `max` characters by eliding the middle, keeping the file name readable. */
export function middleTruncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return '…';
  const tail = Math.ceil((max - 1) * 0.6);
  const head = max - 1 - tail;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

export interface Point {
  x: number;
  y: number;
}

export const NEIGHBORHOOD = {
  width: 900,
  nodeWidth: 250,
  rowHeight: 34,
  nodeHeight: 26,
  /** Neighbors drawn per column; the lists below the graph show the rest. */
  maxRows: 25,
  padding: 12,
} as const;

/** Positions for the focused-file view: importers left, the file center, imports right. */
export function neighborhoodLayout(incoming: number, outgoing: number) {
  const { width, nodeWidth, rowHeight, maxRows, padding } = NEIGHBORHOOD;
  const shownIncoming = Math.min(incoming, maxRows);
  const shownOutgoing = Math.min(outgoing, maxRows);
  const rows = Math.max(1, shownIncoming + (incoming > maxRows ? 1 : 0), shownOutgoing + (outgoing > maxRows ? 1 : 0));
  const height = rows * rowHeight + padding * 2;
  const column = (count: number, x: number): Point[] => {
    const offset = (height - count * rowHeight) / 2;
    return Array.from({ length: count }, (_, index) => ({ x, y: offset + index * rowHeight }));
  };

  return {
    width,
    height,
    incoming: column(shownIncoming, 0),
    outgoing: column(shownOutgoing, width - nodeWidth),
    center: { x: (width - nodeWidth) / 2, y: (height - rowHeight) / 2 },
    hiddenIncoming: incoming - shownIncoming,
    hiddenOutgoing: outgoing - shownOutgoing,
  };
}

/** A horizontal cubic curve between two points. */
export function curve(from: Point, to: Point): string {
  const bend = Math.max(30, Math.abs(to.x - from.x) / 2);
  return `M${from.x},${from.y} C${from.x + bend},${from.y} ${to.x - bend},${to.y} ${to.x},${to.y}`;
}
