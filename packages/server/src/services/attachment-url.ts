import { isIP } from 'node:net';
import { fetchPublicUrl } from '../utils/safe-fetch.js';

export async function downloadAttachment(input: string, deadline: number) {
  const timeoutMs = deadline - Date.now();
  const url = new URL(input);
  const hosts = (process.env.CLAUDE_ATTACHMENT_HOSTS ?? '').toLowerCase().split(',').map(h => h.trim());
  if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(url.hostname)
      || url.hostname.startsWith('[') || !hosts.includes(url.hostname)) {
    throw new Error('Disallowed attachment URL');
  }
  if (timeoutMs <= 0) throw new Error('Attachment timeout');
  const { data, mediaType } = await fetchPublicUrl(url.href, {
    timeoutMs, maxBytes: 10 * 1024 * 1024, allowRedirects: false,
  });
  return { mime: mediaType?.split(';')[0].trim().toLowerCase() ?? '', bytes: data };
}
