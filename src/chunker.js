const NOISE_LINES = new Set([
  '[BLANK_AUDIO]',
  '[Music]',
  '[MUSIC]',
  '[Silence]',
  '[SILENCE]',
  '(music)',
  'you',
  'Thank you.'
]);

function splitTextWithOverlap(text, maxChars = 900, overlap = 140) {
  const clean = (text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const paragraphs = clean.split(/\n{2,}/);
  const chunks = [];
  let current = '';

  const flushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    if (overlap > 0 && trimmed.length > overlap) {
      const tail = trimmed.slice(trimmed.length - overlap);
      const spaceIdx = tail.indexOf(' ');
      current = spaceIdx > 0 ? tail.slice(spaceIdx + 1) : tail;
    } else {
      current = '';
    }
  };

  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;

    if (current && current.length + 2 + p.length > maxChars) {
      flushCurrent();
    }

    if (p.length <= maxChars) {
      current = current ? `${current}\n\n${p}` : p;
      continue;
    }

    // Split oversized paragraph on sentence boundaries or line breaks.
    const units = p.split(/(?<=[.!?])\s+|\n/);
    for (const unit of units) {
      const u = unit.trim();
      if (!u) continue;
      if (u.length > maxChars) {
        if (current) flushCurrent();
        for (let i = 0; i < u.length; i += Math.max(1, maxChars - overlap)) {
          const slice = u.slice(i, i + maxChars).trim();
          if (slice) chunks.push(slice);
        }
        current = '';
        continue;
      }
      if (current && current.length + 1 + u.length > maxChars) {
        flushCurrent();
      }
      current = current ? `${current} ${u}` : u;
    }
  }

  if (current.trim()) {
    const last = current.trim();
    if (!chunks.length || last !== chunks[chunks.length - 1]) {
      chunks.push(last);
    }
  }
  return chunks;
}

export function chunkPlainText(text, { heading = null, maxChars = 900, overlap = 140 } = {}) {
  return splitTextWithOverlap(text, maxChars, overlap).map((piece) => ({
    heading,
    timestampLabel: null,
    timestampSeconds: null,
    text: piece
  }));
}

export function chunkMarkdown(text, { defaultHeading = null, maxChars = 900, overlap = 140 } = {}) {
  const lines = (text || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  const headingStack = [];
  let buffer = [];

  const flush = () => {
    const body = buffer.join('\n').trim();
    if (body) {
      sections.push({
        heading: headingStack.length ? headingStack.join(' > ') : defaultHeading,
        body
      });
    }
    buffer = [];
  };

  for (const line of lines) {
    const match = line.match(/^(#{1,4})\s+(.+)$/);
    if (match) {
      flush();
      const level = match[1].length;
      const title = match[2].trim();
      headingStack.length = Math.min(headingStack.length, level - 1);
      headingStack[level - 1] = title;
    } else {
      buffer.push(line);
    }
  }
  flush();

  const chunks = [];
  for (const sec of sections) {
    for (const piece of splitTextWithOverlap(sec.body, maxChars, overlap)) {
      chunks.push({
        heading: sec.heading,
        timestampLabel: null,
        timestampSeconds: null,
        text: piece
      });
    }
  }
  return chunks;
}

export function parseTimestampSeconds(label) {
  const parts = label.split(':').map((n) => Number(n));
  if (parts.some((n) => Number.isNaN(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

export function chunkTimestampedTranscript(text, { speaker = null, maxChars = 850, overlapLines = 2 } = {}) {
  const lines = (text || '').replace(/\r\n/g, '\n').split('\n');
  const entries = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^\[(\d{2}:\d{2}(?::\d{2})?)\]\s*(.*)$/);
    if (m) {
      const spoken = m[2].trim();
      if (!spoken || NOISE_LINES.has(spoken)) continue;
      entries.push({
        label: m[1],
        seconds: parseTimestampSeconds(m[1]),
        text: speaker ? `[${m[1]}] ${speaker}: ${spoken}` : `[${m[1]}] ${spoken}`
      });
    } else if (!NOISE_LINES.has(line)) {
      entries.push({
        label: null,
        seconds: null,
        text: speaker ? `${speaker}: ${line}` : line
      });
    }
  }

  if (!entries.length) return [];

  const chunks = [];
  let i = 0;
  while (i < entries.length) {
    const group = [];
    let len = 0;
    let j = i;
    while (j < entries.length) {
      const nextLen = len + (group.length ? 1 : 0) + entries[j].text.length;
      if (group.length > 0 && nextLen > maxChars) break;
      group.push(entries[j]);
      len = nextLen;
      j++;
    }
    const first = group[0];
    chunks.push({
      heading: speaker ? `${speaker} transcript` : 'Transcript',
      timestampLabel: first.label,
      timestampSeconds: first.seconds,
      text: group.map((g) => g.text).join('\n')
    });
    if (j >= entries.length) break;
    i = Math.max(i + 1, j - overlapLines);
  }
  return chunks;
}

export function chunkCode(text, { language = null, maxChars = 900, overlap = 120 } = {}) {
  const clean = (text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const heading = language ? `Code (${language})` : 'Code pattern';
  if (clean.length <= maxChars) {
    return [{ heading, timestampLabel: null, timestampSeconds: null, text: clean }];
  }

  const lines = clean.split('\n');
  const chunks = [];
  let buf = [];
  let len = 0;

  for (const line of lines) {
    if (buf.length > 0 && len + 1 + line.length > maxChars) {
      chunks.push({ heading, timestampLabel: null, timestampSeconds: null, text: buf.join('\n') });
      const keep = [];
      let keepLen = 0;
      for (let k = buf.length - 1; k >= 0 && keepLen < overlap; k--) {
        keep.unshift(buf[k]);
        keepLen += buf[k].length + 1;
      }
      buf = keep;
      len = keepLen;
    }
    buf.push(line);
    len += line.length + 1;
  }

  if (buf.length) {
    chunks.push({ heading, timestampLabel: null, timestampSeconds: null, text: buf.join('\n') });
  }
  return chunks;
}
