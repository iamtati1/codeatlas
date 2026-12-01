import { describe, expect, it } from 'vitest';
import { createSseParser, splitCitations } from './sse';

describe('createSseParser', () => {
  it('parses events split anywhere across chunks', () => {
    const events: [string, string][] = [];
    const parser = createSseParser((event, data) => events.push([event, data]));
    const stream = 'event: start\ndata: {"a":1}\n\nevent: delta\ndata: {"text":"he"}\n\nevent: done\r\ndata: {}\r\n\r\n';
    for (let index = 0; index < stream.length; index += 5) parser.push(stream.slice(index, index + 5));
    parser.flush();
    expect(events).toEqual([
      ['start', '{"a":1}'],
      ['delta', '{"text":"he"}'],
      ['done', '{}'],
    ]);
  });
});

describe('splitCitations', () => {
  it('separates text and citation placeholders without interpreting anything else', () => {
    expect(splitCitations('Login [[cite:1]] uses <b>sessions</b> [[cite:2]].')).toEqual([
      { type: 'text', text: 'Login ' },
      { type: 'citation', ordinal: 1 },
      { type: 'text', text: ' uses <b>sessions</b> ' },
      { type: 'citation', ordinal: 2 },
      { type: 'text', text: '.' },
    ]);
    expect(splitCitations('[ [cite:9]] is plain text')).toEqual([{ type: 'text', text: '[ [cite:9]] is plain text' }]);
  });
});
