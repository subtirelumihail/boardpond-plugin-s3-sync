/**
 * Sync = one JSON file in the bucket holding the boards (projects, stories, epics, notes).
 * App settings (theme, open project…) stay on each computer.
 *
 * We remember the file's ETag and a hash of the local boards as of the last sync:
 *   only local changed  → upload       only the bucket changed → download
 *   neither             → nothing      both changed            → conflict: the user picks a side
 */
import type { AppData, PluginContext } from '../types/boardpond';
import type { RemoteObject, S3 } from './s3';

export interface SyncMemory {
  /** Which bucket and file the memory belongs to. Changing them starts over. */
  target?: string;
  etag?: string;
  localHash?: string;
  lastSyncAt?: number;
}

export type SyncOutcome = 'uploaded' | 'downloaded' | 'up-to-date' | 'conflict';

interface SyncFile {
  format: 'boardpond-sync';
  version: 1;
  savedAt: string;
  data: Pick<AppData, 'projects' | 'stories' | 'epics' | 'notes'>;
}

const boards = (d: AppData): SyncFile['data'] => ({ projects: d.projects, stories: d.stories, epics: d.epics, notes: d.notes });

export async function hashData(d: AppData): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(boards(d)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export class SyncEngine {
  private busy = false;

  constructor(
    private ctx: PluginContext,
    private s3: S3,
    private target: () => string,
    private memory: () => SyncMemory,
    private remember: (m: SyncMemory) => Promise<void>,
  ) {}

  get running() {
    return this.busy;
  }

  /** What would a sync do, without changing anything? Used to light up the Sync button. */
  async pending(): Promise<{ outgoing: boolean; incoming: boolean }> {
    const mem = this.current();
    const localHash = await hashData(this.ctx.app.store.getState().data);
    const remote = await this.s3.head();
    return { outgoing: localHash !== mem.localHash, incoming: !!remote && remote.etag !== mem.etag };
  }

  /**
   * force: 'upload' overwrites the bucket with this computer's boards, 'download' replaces this
   * computer's boards with the bucket's. Without force, only the safe direction is taken.
   */
  async sync(force?: 'upload' | 'download'): Promise<SyncOutcome> {
    if (this.busy) return 'up-to-date';
    this.busy = true;
    try {
      const mem = this.current();
      const data = this.ctx.app.store.getState().data;
      const localHash = await hashData(data);
      const remote = await this.s3.head();

      if (!remote) {
        if (force === 'download') throw new Error('There’s nothing in the bucket to download yet');
        return await this.upload(data, localHash);
      }
      if (force === 'upload') return await this.upload(data, localHash);
      if (force === 'download') return await this.download();

      const remoteChanged = remote.etag !== mem.etag;
      const localChanged = localHash !== mem.localHash;
      if (!remoteChanged && !localChanged) {
        await this.remember({ ...mem, lastSyncAt: Date.now() });
        return 'up-to-date';
      }
      if (!remoteChanged) return await this.upload(data, localHash);
      // The bucket changed. If it holds exactly what we have, there's nothing to do.
      const got = await this.s3.get();
      if (!got) return await this.upload(data, localHash);
      const remoteData = parse(got.text).data;
      const remoteHash = await hashData({ ...data, ...remoteData });
      if (remoteHash === localHash) {
        await this.remember({ target: this.target(), etag: got.object.etag, localHash, lastSyncAt: Date.now() });
        return 'up-to-date';
      }
      // A first sync on this computer with boards already in the bucket counts as a conflict.
      if (!localChanged && mem.localHash) return await this.apply(got.object, remoteData);
      return 'conflict';
    } finally {
      this.busy = false;
    }
  }

  /** The memory, or a blank one if it was for another bucket or file. */
  private current(): SyncMemory {
    const mem = this.memory();
    return mem.target === this.target() ? mem : {};
  }

  private async upload(data: AppData, localHash: string): Promise<SyncOutcome> {
    const file: SyncFile = { format: 'boardpond-sync', version: 1, savedAt: new Date().toISOString(), data: boards(data) };
    const object = await this.s3.put(JSON.stringify(file));
    await this.remember({ target: this.target(), etag: object.etag, localHash, lastSyncAt: Date.now() });
    return 'uploaded';
  }

  private async download(): Promise<SyncOutcome> {
    const got = await this.s3.get();
    if (!got) throw new Error('There’s nothing in the bucket to download yet');
    return this.apply(got.object, parse(got.text).data);
  }

  private async apply(object: RemoteObject, remoteData: SyncFile['data']): Promise<SyncOutcome> {
    const store = this.ctx.app.store.getState();
    store.replaceData({ ...store.data, ...remoteData, version: 1, settings: store.data.settings });
    const localHash = await hashData(this.ctx.app.store.getState().data);
    await this.remember({ target: this.target(), etag: object.etag, localHash, lastSyncAt: Date.now() });
    return 'downloaded';
  }
}

export function parse(text: string): SyncFile {
  let j: SyncFile;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('The file in the bucket is not valid JSON');
  }
  if (j?.format !== 'boardpond-sync' || !j.data || !Array.isArray(j.data.projects)) throw new Error('The file in the bucket is not a Boardpond sync file');
  return j;
}
