import { describe, expect, it } from 'vitest';
import { createSseParser } from '../src/sse';

function collect(chunks: string[]) {
  const messages: [string, string][] = [];
  const parse = createSseParser((event, data) => messages.push([event, data]));
  chunks.forEach(parse);
  return messages;
}

describe('createSseParser', () => {
  it('parses the server wire format (no space after the colon)', () => {
    expect(collect(['event:hello\nid:0\ndata:{"type":"hello","seq":0}\n\n'])).toEqual([
      ['hello', '{"type":"hello","seq":0}'],
    ]);
  });

  it('strips one leading space, handles CRLF and messages split across chunks', () => {
    expect(collect(['event: question-asked\r\nda', 'ta: {"seq":1}\r\n', '\r\n'])).toEqual([
      ['question-asked', '{"seq":1}'],
    ]);
  });

  it('joins multi-line data, ignores comments and defaults the event name', () => {
    expect(collect([': keep-alive\n\ndata:a\ndata:b\n\nevent:x\n\n'])).toEqual([['message', 'a\nb']]);
  });

  it('waits for the blank line before dispatching', () => {
    expect(collect(['data:1\n'])).toEqual([]);
  });
});
