// Native thought parts are separate from text. Also suppress known raw markup
// defensively, including delimiters split across streamed provider parts.
export class VisibleText {
  private buffer = '';
  private inThought = false;

  public push(text: string, final = false): string {
    this.buffer += text;
    const tokens = ['<think>', '</think>', '<|channel>thought', '<channel|>', '<|channel>final'];
    let output = '';
    let match: RegExpExecArray | null;
    const markers = /<\/?think>|<\|channel>(?:thought|final)|<channel\|>/gi;
    let cursor = 0;
    while ((match = markers.exec(this.buffer)) !== null) {
      if (!this.inThought) output += this.buffer.slice(cursor, match.index);
      this.inThought = ['<think>', '<|channel>thought'].includes(match[0].toLowerCase());
      cursor = markers.lastIndex;
    }
    const tail = this.buffer.slice(cursor);
    const lower = tail.toLowerCase();
    let retained = Math.min(tail.length, 16);
    while (retained > 0 && !tokens.some((token) => token.startsWith(lower.slice(-retained))))
      retained--;
    // Hold a possible prefix until the next fragment. Drop incomplete markers at EOF.
    if (!this.inThought) output += tail.slice(0, tail.length - retained);
    this.buffer = retained && !final ? tail.slice(-retained) : '';
    return output;
  }
}

export async function* readSseJson<T>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let data: string[] = [];
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      pending += item.value;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trimEnd();
        if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        if (!line && data.length) {
          if (data.join('\n').trim() === '[DONE]') return;
          yield JSON.parse(data.join('\n')) as T;
          data = [];
        }
      }
    }
    if (pending.startsWith('data:')) data.push(pending.slice(5).trimStart());
    if (data.length && data.join('\n').trim() !== '[DONE]') yield JSON.parse(data.join('\n')) as T;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
