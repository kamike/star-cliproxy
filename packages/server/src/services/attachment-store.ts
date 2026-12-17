import { randomUUID } from 'node:crypto';
import type { Attachment } from './claude-attachments.js';

interface StoredFile {
  owner: string;
  data: Attachment;
  expires: number;
  metadata: {
    id: string;
    type: 'file';
    filename: string;
    mime_type: string;
    size_bytes: number;
    created_at: string;
    expires_at: string;
    downloadable: false;
  };
}

// Scoped to one app instance. Neither the map nor its contents are serialized.
export class AttachmentStore {
  private files = new Map<string, StoredFile>();

  sweep() {
    const now = Date.now();
    for (const [id, file] of this.files) if (file.expires <= now) this.files.delete(id);
  }

  add(owner: string, filename: string, data: Attachment) {
    this.sweep();
    let total = 0, used = 0, count = 0;
    for (const file of this.files.values()) {
      total += file.data.bytes.length;
      if (owner === file.owner) {
        used += file.data.bytes.length;
        count++;
      }
    }
    const size = data.bytes.length;
    if (count >= 32 || this.files.size >= 256 || used + size > 32 * 1024 ** 2 || total + size > 128 * 1024 ** 2) return;
    const id = 'file_' + randomUUID().replaceAll('-', '');
    const now = Date.now();
    const expires = now + 3600_000;
    const metadata: StoredFile['metadata'] = {
      id, type: 'file', filename, mime_type: data.mime, size_bytes: size, downloadable: false,
      created_at: new Date(now).toISOString(), expires_at: new Date(expires).toISOString(),
    };
    this.files.set(id, { owner, data, metadata, expires });
    return metadata;
  }

  get(owner: string, id: string) {
    const file = this.files.get(id);
    if (file?.owner === owner && file.expires > Date.now()) return file;
  }

  delete(owner: string, id: string) {
    return !!this.get(owner, id) && this.files.delete(id);
  }

  clear() {
    this.files.clear();
  }
}
