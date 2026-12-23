// The sync decisions, with an in-memory bucket and store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine, type SyncMemory } from '../src/sync.ts';

function setup(initial = 'A') {
  let n = 0;
  const bucket: { text: string | null; etag: string } = { text: null, etag: '' };
  const s3 = {
    async head() { return bucket.text === null ? null : { etag: bucket.etag }; },
    async get() { return bucket.text === null ? null : { text: bucket.text, object: { etag: bucket.etag } }; },
    async put(text: string) { bucket.text = text; bucket.etag = `"e${++n}"`; return { etag: bucket.etag }; },
  };
  const blank = (title: string) => ({ version: 1, settings: { theme: 'light' }, projects: [{ id: 'p', name: title }], stories: [], epics: [], notes: [] });
  let data: any = blank(initial);
  const ctx: any = { app: { store: { getState: () => ({ data, replaceData: (d: any) => (data = d) }) } } };
  let memory: SyncMemory = {};
  const engine = new SyncEngine(ctx, s3 as any, () => 'target', () => memory, async (m) => void (memory = m));
  return {
    engine,
    bucket,
    edit: (title: string) => (data = { ...data, projects: [{ id: 'p', name: title }] }),
    title: () => data.projects[0].name,
    otherComputer: (title: string) => s3.put(JSON.stringify({ format: 'boardpond-sync', version: 1, savedAt: '', data: { ...blank(title), settings: undefined } })),
    forget: () => (memory = {}),
  };
}

test('first sync uploads, then nothing to do', async () => {
  const t = setup();
  assert.equal(await t.engine.sync(), 'uploaded');
  assert.equal(JSON.parse(t.bucket.text!).data.projects[0].name, 'A');
  assert.equal(await t.engine.sync(), 'up-to-date');
  assert.deepEqual(await t.engine.pending(), { outgoing: false, incoming: false });
});

test('local change uploads', async () => {
  const t = setup();
  await t.engine.sync();
  t.edit('B');
  assert.deepEqual(await t.engine.pending(), { outgoing: true, incoming: false });
  assert.equal(await t.engine.sync(), 'uploaded');
  assert.equal(JSON.parse(t.bucket.text!).data.projects[0].name, 'B');
});

test('remote change downloads and keeps local settings', async () => {
  const t = setup();
  await t.engine.sync();
  await t.otherComputer('C');
  assert.deepEqual(await t.engine.pending(), { outgoing: false, incoming: true });
  assert.equal(await t.engine.sync(), 'downloaded');
  assert.equal(t.title(), 'C');
  assert.equal(await t.engine.sync(), 'up-to-date');
});

test('both changed is a conflict; forcing picks a side', async () => {
  const t = setup();
  await t.engine.sync();
  await t.otherComputer('Remote');
  t.edit('Local');
  assert.equal(await t.engine.sync(), 'conflict');
  assert.equal(t.title(), 'Local', 'nothing is lost on conflict');
  assert.equal(await t.engine.sync('download'), 'downloaded');
  assert.equal(t.title(), 'Remote');
  t.edit('Mine');
  await t.otherComputer('Theirs');
  assert.equal(await t.engine.sync('upload'), 'uploaded');
  assert.equal(JSON.parse(t.bucket.text!).data.projects[0].name, 'Mine');
});

test('a new computer with different boards gets a conflict, not an overwrite', async () => {
  const t = setup('Fresh');
  await t.otherComputer('Existing');
  assert.equal(await t.engine.sync(), 'conflict');
  assert.equal(t.title(), 'Fresh');
  assert.equal(JSON.parse(t.bucket.text!).data.projects[0].name, 'Existing');
});

test('a new computer with the same boards is already in sync', async () => {
  const t = setup('Same');
  await t.otherComputer('Same');
  assert.equal(await t.engine.sync(), 'up-to-date');
});
