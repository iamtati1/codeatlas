/**
 * Incremental parser for server-sent events (`event:` and `data:` lines,
 * blank-line separated). Chunks can split events anywhere.
 */
export function createSseParser(onEvent: (event: string, data: string) => void) {
  let buffer = '';

  const dispatch = (block: string) => {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length > 0) onEvent(event, data.join('\n'));
  };

  return {
    push(chunk: string) {
      buffer += chunk.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        dispatch(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    },
    flush() {
      if (buffer.trim()) dispatch(buffer);
      buffer = '';
    },
  };
}

export type ContentSegment = { type: 'text'; text: string } | { type: 'citation'; ordinal: number };

/** Splits answer text into plain text and `[[cite:n]]` placeholders. Nothing is ever parsed as HTML. */
export function splitCitations(content: string): ContentSegment[] {
  const segments: ContentSegment[] = [];
  let last = 0;
  for (const match of content.matchAll(/\[\[cite:(\d+)\]\]/g)) {
    if (match.index! > last) segments.push({ type: 'text', text: content.slice(last, match.index) });
    segments.push({ type: 'citation', ordinal: Number(match[1]) });
    last = match.index! + match[0].length;
  }
  if (last < content.length) segments.push({ type: 'text', text: content.slice(last) });
  return segments;
}
