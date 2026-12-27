/**
 * Rebuilds the conversation from the fields the app uses and refuses everything else. The model, system
 * prompt, tools and limits are never taken from the request; this keeps the messages from smuggling in
 * operator (system) turns, server tools, remote files or dearer cache settings.
 */
export class Rejected extends Error {}

const MAX_MESSAGES = 600;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const str = (v, what) => { if (typeof v !== 'string') throw new Rejected(`${what} is not text`); return v; };

function source(s, types) {
  if (s?.type !== 'base64' || !types.includes(s.media_type)) throw new Rejected('only embedded images and PDFs can be sent');
  return { type: 'base64', media_type: s.media_type, data: str(s.data, 'attachment') };
}
const text = (b) => ({ type: 'text', text: str(b.text, 'text') });
const image = (b) => ({ type: 'image', source: source(b.source, IMAGE_TYPES) });
const document = (b) => ({
  type: 'document', source: source(b.source, ['application/pdf']), ...(typeof b.title === 'string' ? { title: b.title.slice(0, 200) } : {}),
});
const nested = { text, image, document };
const BLOCKS = {
  user: {
    ...nested,
    tool_result: (b) => ({
      type: 'tool_result', tool_use_id: str(b.tool_use_id, 'tool_use_id'),
      ...(b.content === undefined ? {} : { content: content(b.content, nested) }), ...(b.is_error === true ? { is_error: true } : {}),
    }),
  },
  assistant: {
    text,
    thinking: (b) => ({ type: 'thinking', thinking: str(b.thinking, 'thinking'), signature: str(b.signature, 'signature') }),
    redacted_thinking: (b) => ({ type: 'redacted_thinking', data: str(b.data, 'thinking') }),
    tool_use: (b) => {
      if (!b.input || typeof b.input !== 'object') throw new Rejected('bad tool call');
      return { type: 'tool_use', id: str(b.id, 'tool id'), name: str(b.name, 'tool name'), input: b.input };
    },
    fallback: (b) => ({ type: 'fallback', from: { model: str(b.from?.model, 'model') }, to: { model: str(b.to?.model, 'model') } }),
  },
};

function content(value, kinds) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw new Rejected('bad message content');
  return value.map((b) => {
    if (!b || !Object.hasOwn(kinds, b.type)) throw new Rejected(`"${String(b?.type).slice(0, 40)}" content is not allowed here`);
    return kinds[b.type](b);
  });
}

export function cleanMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new Rejected('no messages');
  if (messages.length > MAX_MESSAGES) throw new Rejected('the conversation is too long');
  return messages.map((m) => {
    if (!m || !Object.hasOwn(BLOCKS, m.role)) throw new Rejected('bad message role');
    return { role: m.role, content: content(m.content, BLOCKS[m.role]) };
  });
}
