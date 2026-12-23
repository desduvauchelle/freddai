// Accept only canonical phone identities supplied by the linked-device transport.
function phone(jid) {
  return /^([1-9]\d{5,14})(?::\d+)?@s\.whatsapp\.net$/.exec(jid)?.[1];
}

export function route(key, ownJid, allowed, sent) {
  const sender = phone(key.remoteJid);
  const own = phone(ownJid);
  if (!key.id || !sender || !own) return null;
  if (key.fromMe && (sender !== own || sent.has(key.id))) return null;
  if (sender !== own && !allowed.includes('+' + sender)) return null;
  return { chat: key.remoteJid, conversation: 'whatsapp:+' + sender };
}

export function formatReply(markdown) {
  const lines = markdown.split('\n');
  const output = [];
  let fenced = false;
  let inTable = false;
  const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const separator = line => line?.includes('|') && cells(line).every(cell => /^:?-{3,}:?$/.test(cell));
  for (const [index, line] of lines.entries()) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      output.push('```');
      continue;
    }
    if (fenced) { output.push(line); continue; }
    if (inTable && separator(line)) continue;
    inTable = line.includes('|') && (inTable || separator(lines[index + 1]));
    const text = inTable ? cells(line).join(' — ') : line;
    output.push(text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)')
      .replace(/\*\*(.+?)\*\*|__([^_]+)__|\*([^*\n]+)\*/g, (_, bold, strong, italic) =>
        italic ? '_' + italic + '_' : '*' + (bold ?? strong) + '*'));
  }
  return output.join('\n');
}

export function splitReply(text, limit = 4000) {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError('Invalid chunk size');
  const chunks = [];
  let current = '';
  for (const char of text) {
    if (current.length + char.length > limit) {
      chunks.push(current);
      current = '';
    }
    current += char;
  }
  if (current) chunks.push(current);
  return chunks;
}
