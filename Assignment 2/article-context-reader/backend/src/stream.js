// Readers for streamed HTTP bodies. They accept anything async-iterable that yields bytes or
// strings (a fetch() Response body in Node, or a test double), and decode UTF-8 safely across
// chunk boundaries.

export async function* readLines(body) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop(); // the last piece may be an incomplete line
    for (const line of lines) yield line;
  }
  buffer += decoder.decode();
  if (buffer) yield buffer;
}

/** Server-Sent Events: yields the joined `data:` payload of each event. */
export async function* readSseData(body) {
  let data = [];
  for await (const line of readLines(body)) {
    if (line === '') {
      if (data.length) yield data.join('\n');
      data = [];
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).replace(/^ /, ''));
    } // ":" comments, "event:", "id:" lines are ignored
  }
  if (data.length) yield data.join('\n');
}
