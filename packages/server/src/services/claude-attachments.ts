import type { AttachmentStore } from './attachment-store.js';
import { isUtf8 } from 'node:buffer';
import { downloadAttachment } from './attachment-url.js';
import type { ChatMessage, ChatMessageContentPart as Part, ValidationConfig } from '@star-cliproxy/shared';
import { sanitizeDelimiters } from '../utils/message-converter.js';

export class AttachmentError extends Error {}
const kinds = new Set(['image', 'image_url', 'input_image', 'document', 'file', 'input_file']);
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MiB = 1024 * 1024;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function decode(data: unknown): Buffer {
  if (typeof data !== 'string' || !data || data.length > 14 * MiB || /[^A-Za-z0-9+/=]/.test(data)) {
    throw new AttachmentError('Invalid or oversized Base64 attachment.');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw new AttachmentError('Invalid Base64 padding.');
  return bytes;
}

function checkImage(mime: string, bytes: Buffer) {
  const header = bytes.subarray(0, 12).toString('hex');
  const valid = (mime === 'image/png' && header.startsWith('89504e470d0a1a0a'))
    || (mime === 'image/jpeg' && header.startsWith('ffd8ff'))
    || (mime === 'image/gif' && /^47494638(37|39)61/.test(header))
    || (mime === 'image/webp' && /^52494646.{8}57454250/.test(header));
  if (!valid || bytes.length > 5 * MiB) throw new AttachmentError('Expected PNG, JPEG, GIF or WebP up to 5 MiB.');
}

export interface Attachment {
  mime: string;
  bytes: Buffer;
}

const textTypes = new Set(['application/json', 'application/javascript', 'application/xml', 'application/yaml']);
const extensions = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
  ...Object.fromEntries('txt md markdown csv tsv json jsonl js mjs ts tsx jsx py go rs java c h cpp css html xml yml yaml sql sh'.split(' ')
    .map(ext => [ext, 'text/plain'])),
}));

export function validateAttachment(mime: string, bytes: Buffer, filename?: string): Attachment {
  if (!bytes.length || bytes.length > 10 * MiB) throw new AttachmentError('Expected a nonempty file up to 10 MiB.');
  if (!mime || mime === 'application/octet-stream') {
    mime = extensions.get(filename?.split('.').pop()?.toLowerCase() ?? '') ?? '';
  }
  if (imageTypes.has(mime)) {
    checkImage(mime, bytes);
  } else if (mime === 'application/pdf') {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new AttachmentError('Invalid PDF signature.');
  } else if (mime.startsWith('text/') || textTypes.has(mime)) {
    if (bytes.length > MiB || !isUtf8(bytes) || bytes.includes(0) || !bytes.toString().trim()) {
      throw new AttachmentError('Expected nonempty UTF-8 text up to 1 MiB.');
    }
    mime = 'text/plain';
  } else {
    throw new AttachmentError('Unsupported attachment type.');
  }
  return { mime, bytes };
}

async function attachment(part: Part, deadline: number, files?: AttachmentStore, owner?: string): Promise<Attachment> {
  const source = object(part.source);
  const file = part.type === 'file' ? object(part.file) : part;
  const id = source.type === 'file' ? source.file_id : file.file_id;
  if (id !== undefined || source.type === 'file') {
    const stored = typeof id === 'string' && owner && files?.get(owner, id);
    if (!stored) throw new AttachmentError('Unknown or expired file.');
    return stored.data;
  }
  const filename = typeof file.filename === 'string' ? file.filename : undefined;
  const imageUrl = typeof part.image_url === 'string' ? part.image_url : object(part.image_url).url;
  const url = source.type === 'url' ? source.url : imageUrl ?? file.file_url;
  const data = url ?? file.file_data;
  if (typeof data === 'string' && data.startsWith('data:')) {
    const match = /^data:([^;,]+)(?:;charset=utf-8)?;base64,/i.exec(data);
    if (!match) throw new AttachmentError('Expected a Base64 data URL.');
    return validateAttachment(match[1].toLowerCase(), decode(data.slice(match[0].length)), filename);
  }
  if (typeof url === 'string') {
    try {
      const result = await downloadAttachment(url, deadline);
      return validateAttachment(result.mime, result.bytes);
    } catch {
      throw new AttachmentError('Cannot fetch attachment. Use Base64 or allowlisted public HTTPS hosts.');
    }
  }
  if (source.type === 'text' && typeof source.data === 'string' &&
      (source.media_type == null || source.media_type === 'text/plain')) {
    return validateAttachment('text/plain', Buffer.from(source.data));
  }
  if (source.type === 'base64' && typeof source.media_type === 'string') {
    return validateAttachment(source.media_type, decode(source.data));
  }
  if (typeof file.file_data === 'string') return validateAttachment('', decode(file.file_data), filename);
  throw new AttachmentError('Invalid attachment source.');
}

// One CLI user event per HTTP request. Multiple events would start multiple model turns.
export async function claudeInput(
  messages: ChatMessage[], limits: ValidationConfig, files?: AttachmentStore, owner?: string, toolHeader?: string,
): Promise<string | undefined> {
  const turns = messages.filter(m => m.role !== 'system' && m.role !== 'developer');
  if (!toolHeader && !messages.some(m => Array.isArray(m.content) && m.content.some(p => kinds.has(p?.type)))) return;
  if (messages.some(m => m.role !== 'user' && Array.isArray(m.content) && m.content.some(p => kinds.has(p?.type)))) {
    throw new AttachmentError('Attachments require a user message.');
  }
  const deadline = Date.now() + 15_000;
  const content: Part[] = toolHeader ? [{ type: 'text', text: toolHeader }] : [];
  let count = 0, size = 0, total = toolHeader?.length ?? 0;
  for (const [index, turn] of turns.entries()) {
    let length = 0;
    const text = (value: string) => {
      length += value.length;
      total += value.length;
      if (length > limits.maxMessageLength || total > limits.maxPromptLength) {
        throw new AttachmentError('Expanded attachment text exceeds prompt limits.');
      }
      if (value.trim()) content.push({ type: 'text', text: sanitizeDelimiters(value.replace(/\0/g, '')) });
    };
    if (toolHeader || turns.length > 1) {
      const role = turn.role === 'assistant' ? 'assistant' : 'user';
      content.push({ type: 'text', text: (index ? '\n\n' : '') + '<|' + role + '|> ' });
    }
    if (typeof turn.content === 'string') {
      text(turn.content);
      continue;
    }
    if (!Array.isArray(turn.content)) throw new AttachmentError('Expected message text or a content array.');
    for (const part of turn.content) {
      if (['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string') {
        text(part.text);
        continue;
      }
      if (!kinds.has(part?.type)) throw new AttachmentError('Unsupported block in attachment conversation.');
      if (++count > 20) throw new AttachmentError('At most 20 attachments per request.');
      const { mime, bytes } = await attachment(part, deadline, files, owner);
      const isImage = imageTypes.has(mime);
      if ((!isImage && ['image', 'image_url', 'input_image'].includes(part.type))
          || (isImage && part.type === 'document')) {
        throw new AttachmentError('Attachment type does not match its block.');
      }
      size += bytes.length;
      if (size > 10 * MiB) throw new AttachmentError('Combined attachments exceed 10 MiB.');
      if (mime === 'text/plain') text(bytes.toString('utf8'));
      else content.push({
        type: isImage ? 'image' : 'document',
        source: { type: 'base64', media_type: mime, data: bytes.toString('base64') },
      });
    }
  }
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}
