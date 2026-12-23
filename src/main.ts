/**
 * S3 Sync for Boardpond.
 *
 * Keeps your boards in one file in your own S3 bucket (AWS S3 or any S3-compatible storage).
 * Sync automatically, or only when you press Sync. Point several computers at the same
 * bucket to keep them in sync.
 */
import type { PluginContext, SyncButtonState } from '../types/boardpond';
import { S3, S3Error, type S3Config } from './s3';
import { SyncEngine, type SyncMemory, type SyncOutcome } from './sync';

const AUTO_DELAY_MS = 15_000; // after the last edit
const POLL_MS = 5 * 60_000; // look for changes from other computers
const CHECK_MS = 60_000; // refresh the Sync button's counts

const DEFAULTS: S3Config = { endpoint: '', region: 'us-east-1', bucket: '', key: 'boardpond/boardpond-sync.json', accessKeyId: '', secretAccessKey: '', sessionToken: '', pathStyle: false };

const PROVIDERS = [
  { id: 'aws', name: 'AWS S3', endpoint: '', region: 'us-east-1', pathStyle: false, hint: 'Leave the endpoint empty and use your bucket’s region.' },
  { id: 'r2', name: 'Cloudflare R2', endpoint: 'https://<account-id>.r2.cloudflarestorage.com', region: 'auto', pathStyle: true, hint: 'Find the account ID in the R2 dashboard. Region is “auto”.' },
  { id: 'b2', name: 'Backblaze B2', endpoint: 'https://s3.<region>.backblazeb2.com', region: 'us-west-004', pathStyle: true, hint: 'Use the bucket’s S3 endpoint and its region (e.g. us-west-004).' },
  { id: 'other', name: 'Other (MinIO, Wasabi, Spaces…)', endpoint: 'https://', region: 'us-east-1', pathStyle: true, hint: 'Use your service’s S3 endpoint and region.' },
] as const;

const CORS_JSON = JSON.stringify([{ AllowedOrigins: ['*'], AllowedMethods: ['GET', 'PUT', 'HEAD'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 }], null, 2);

interface State {
  config: S3Config;
  configured: boolean;
  memory: SyncMemory;
  autoSync: boolean;
  status: 'idle' | 'testing' | 'syncing' | 'conflict' | 'error';
  message?: string;
  pending: { outgoing: boolean; incoming: boolean };
}

export function activate(ctx: PluginContext) {
  const s = ctx.storage;
  const saved = s.get<S3Config>('config');
  const state: State = {
    config: { ...DEFAULTS, ...saved },
    configured: !!saved?.bucket && !!saved.accessKeyId,
    memory: s.get<SyncMemory>('memory') ?? {},
    autoSync: s.get<boolean>('autoSync') ?? true,
    status: s.get<boolean>('conflict') ? 'conflict' : 'idle',
    pending: { outgoing: false, incoming: false },
  };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<State>) => {
    Object.assign(state, patch);
    listeners.forEach((fn) => fn());
    refreshButton();
  };

  const s3 = new S3(() => state.config);
  const target = () => `${state.config.endpoint}|${state.config.bucket}|${state.config.key}`;
  const engine = new SyncEngine(ctx, s3, target, () => state.memory, async (m) => {
    state.memory = m;
    await s.set('memory', m);
  });

  /* --------------------------------- button -------------------------------- */

  const syncButton = ctx.ui.registerSyncButton({ label: 'S3', onSync: () => runSync() });
  function refreshButton() {
    const b: SyncButtonState = {
      hidden: !state.configured,
      busy: state.status === 'syncing',
      outgoing: state.pending.outgoing ? 1 : 0,
      incoming: state.pending.incoming ? 1 : 0,
      lastSync: state.memory.lastSyncAt ?? null,
      error: state.status === 'error' ? state.message : state.status === 'conflict' ? 'Both sides changed: open S3 Sync to choose' : null,
      details: [`${state.config.bucket}/${state.config.key}`],
    };
    syncButton.update(b);
  }
  async function checkPending() {
    if (!state.configured || engine.running) return;
    try {
      set({ pending: await engine.pending() });
    } catch {
      // Offline or misconfigured: the next sync shows the error.
    }
  }

  /* ---------------------------------- sync --------------------------------- */

  const describe: Record<SyncOutcome, string> = {
    uploaded: 'Uploaded your boards to the bucket',
    downloaded: 'Downloaded the latest boards from the bucket',
    'up-to-date': 'Everything is up to date',
    conflict: 'Both this computer and the bucket changed since the last sync',
  };

  async function runSync(force?: 'upload' | 'download', quiet = false) {
    if (!state.configured || engine.running) return;
    set({ status: 'syncing', message: undefined });
    try {
      const outcome = await engine.sync(force);
      await s.set('conflict', outcome === 'conflict');
      set({ status: outcome === 'conflict' ? 'conflict' : 'idle', message: describe[outcome], pending: outcome === 'conflict' ? { outgoing: true, incoming: true } : { outgoing: false, incoming: false } });
      if (outcome === 'downloaded' || (!quiet && outcome !== 'up-to-date')) ctx.ui.toast(`S3: ${describe[outcome]}`, outcome === 'conflict' ? 'error' : 'info');
    } catch (err) {
      set({ status: 'error', message: (err as Error).message });
      if (!quiet) ctx.ui.toast((err as Error).message, 'error');
    }
  }

  // Auto sync: shortly after edits, on a timer, and at start-up. Manual mode only lights up the button.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  const autoAllowed = () => state.autoSync && state.configured && state.status !== 'conflict';
  const unsubscribe = ctx.app.store.subscribe((st, prev) => {
    const d = st.data, p = prev.data;
    if (d === p || (d.projects === p.projects && d.stories === p.stories && d.epics === p.epics && d.notes === p.notes)) return;
    if (!state.configured) return;
    if (!state.pending.outgoing) set({ pending: { ...state.pending, outgoing: true } });
    if (autoAllowed()) {
      clearTimeout(timer);
      timer = setTimeout(() => void runSync(undefined, true), AUTO_DELAY_MS);
    } else {
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => void checkPending(), 2000);
    }
  });
  // Every minute: in auto mode, sync if it's been a while; in manual mode, refresh the button's counts.
  const poll = setInterval(() => {
    if (autoAllowed()) {
      if (Date.now() - (state.memory.lastSyncAt ?? 0) >= POLL_MS) void runSync(undefined, true);
    } else void checkPending();
  }, CHECK_MS);
  const startup = setTimeout(() => (autoAllowed() ? void runSync(undefined, true) : void checkPending()), 3000);
  ctx.onDispose(() => {
    unsubscribe();
    clearTimeout(timer);
    clearTimeout(checkTimer);
    clearTimeout(startup);
    clearInterval(poll);
    syncButton.dispose();
  });
  refreshButton();

  /* ---------------------------------- view --------------------------------- */

  ctx.ui.registerView({
    id: 'settings',
    title: 'S3 Sync',
    icon: '🪣',
    mount(el) {
      const render = () => el.replaceChildren(view());
      listeners.add(render);
      render();
      const tick = setInterval(render, 30_000); // keep "synced x min ago" fresh
      return () => {
        listeners.delete(render);
        clearInterval(tick);
      };
    },
  });

  let editing = !state.configured;

  function view(): HTMLElement {
    const root = h('div', { class: 's3' });
    root.append(style());
    root.append(
      h('h1', {}, '🪣 S3 Sync'),
      h('p', { class: 's3-muted' }, 'Keeps your projects, stories, epics and notes in one file in your own S3 bucket. Works with AWS S3, Cloudflare R2, Backblaze B2, MinIO and other S3-compatible storage. Point other computers at the same bucket to keep them in sync.'),
    );
    if (editing) {
      root.append(configCard(), corsCard());
      return root;
    }

    const c = state.config;
    const where = h('div', { class: 's3-target' }, h('b', {}, c.bucket), h('div', { class: 's3-muted' }, `${c.key} · ${c.endpoint ? new URL(c.endpoint).host : `AWS ${c.region}`}`));
    const edit = button('Edit', 'btn sm', () => {
      editing = true;
      listeners.forEach((fn) => fn());
    });

    const syncBtn = button(state.status === 'syncing' ? 'Syncing…' : 'Sync now', 'btn primary', () => void runSync());
    syncBtn.disabled = state.status === 'syncing';
    const auto = h('label', { class: 's3-check' });
    const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
    box.checked = state.autoSync;
    box.onchange = async () => {
      await s.set('autoSync', box.checked);
      set({ autoSync: box.checked });
      if (box.checked) void runSync(undefined, true);
    };
    auto.append(box, ' Sync automatically (after changes and every 5 minutes)');
    const hint = h('p', { class: 's3-muted' }, state.autoSync ? '' : 'Manual mode: press Sync in the sidebar (above Settings) when it shows changes.');

    root.append(card(h('div', { class: 's3-row s3-between' }, where, edit), h('div', { class: 's3-row' }, syncBtn, auto), hint, statusLine()));

    if (state.status === 'conflict') {
      root.append(
        card(
          h('b', {}, '⚠️ Choose which version to keep'),
          h('p', { class: 's3-muted' }, 'Your boards changed on this computer and in the bucket (probably from another computer) since the last sync. Automatic sync is paused until you choose.'),
          h('div', { class: 's3-row' }, button('Keep this computer’s boards', 'btn', () => void forceUpload()), button('Use the bucket’s version', 'btn', () => void forceDownload())),
        ),
      );
    }

    const adv = h('details', { class: 's3-card' });
    adv.append(
      h('summary', {}, 'Advanced'),
      h('p', { class: 's3-muted' }, 'Replace one side with the other, whatever changed.'),
      h('div', { class: 's3-row' }, button('Upload (overwrite the bucket)', 'btn sm', () => void forceUpload()), button('Download (replace this computer)', 'btn sm', () => void forceDownload())),
    );
    root.append(adv, corsCard(true));
    return root;
  }

  async function forceUpload() {
    if (await ctx.ui.confirm({ title: 'Upload this computer’s boards?', message: 'The file in the bucket is replaced with the boards on this computer.', confirmLabel: 'Upload' })) await runSync('upload');
  }
  async function forceDownload() {
    if (await ctx.ui.confirm({ title: 'Replace this computer’s boards?', message: 'All projects, stories, epics and notes on this computer are replaced with the copy from the bucket. Tip: export a backup first (Settings → Export).', confirmLabel: 'Replace', danger: true })) await runSync('download');
  }

  function statusLine() {
    const m = state.memory.lastSyncAt && state.memory.target === target() ? `Last synced ${ago(state.memory.lastSyncAt)}.` : 'Not synced yet.';
    return h('div', { class: state.status === 'error' ? 's3-status error' : 's3-status' }, state.message ? `${state.message}. ` : '', m);
  }

  function configCard() {
    const c = { ...state.config };
    const field = (label: string, key: keyof S3Config, opts: { placeholder?: string; type?: string; help?: string } = {}) => {
      const input = h('input', { class: 's3-input', placeholder: opts.placeholder ?? '', type: opts.type ?? 'text', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
      input.value = String(c[key] ?? '');
      input.oninput = () => ((c as Record<string, unknown>)[key] = input.value.trim());
      const wrap = h('label', { class: 's3-field' }, h('span', {}, label), input);
      if (opts.help) wrap.append(h('small', { class: 's3-muted' }, opts.help));
      return { wrap, input };
    };

    const provider = h('select', { class: 's3-input' }) as HTMLSelectElement;
    for (const p of PROVIDERS) provider.append(h('option', { value: p.id }, p.name));
    provider.value = c.endpoint ? (c.endpoint.includes('r2.cloudflarestorage') ? 'r2' : c.endpoint.includes('backblazeb2') ? 'b2' : 'other') : 'aws';
    const providerHint = h('small', { class: 's3-muted' }, PROVIDERS.find((p) => p.id === provider.value)!.hint);

    const endpoint = field('Endpoint', 'endpoint', { placeholder: 'Empty for AWS' });
    const region = field('Region', 'region', { placeholder: 'us-east-1' });
    const bucket = field('Bucket', 'bucket', { placeholder: 'my-boardpond-bucket' });
    const key = field('File path in the bucket', 'key', { placeholder: 'boardpond/boardpond-sync.json' });
    const access = field('Access key ID', 'accessKeyId');
    const secret = field('Secret access key', 'secretAccessKey', { type: 'password' });
    const token = field('Session token (optional)', 'sessionToken', { type: 'password', help: 'Only for temporary credentials.' });
    const pathStyle = h('input', { type: 'checkbox' }) as HTMLInputElement;
    pathStyle.checked = c.pathStyle;
    pathStyle.onchange = () => (c.pathStyle = pathStyle.checked);
    const pathLabel = h('label', { class: 's3-check' }, pathStyle, ' Path-style URLs (endpoint/bucket/file). Most non-AWS services need this.');

    provider.onchange = () => {
      const p = PROVIDERS.find((x) => x.id === provider.value)!;
      c.endpoint = p.endpoint;
      c.region = p.region;
      c.pathStyle = p.pathStyle;
      endpoint.input.value = p.endpoint;
      region.input.value = p.region;
      pathStyle.checked = p.pathStyle;
      providerHint.textContent = p.hint;
    };

    const result = h('div', { class: 's3-status' });
    const validate = () => {
      if (!c.bucket || !c.accessKeyId || !c.secretAccessKey || !c.region || !c.key) return 'Fill in the bucket, region, file path and both keys';
      if (c.endpoint && (c.endpoint.includes('<') || !/^https?:\/\/[^/]+/.test(c.endpoint))) return 'The endpoint should look like https://host';
      return null;
    };
    const test = button('Test connection', 'btn', async () => {
      const problem = validate();
      if (problem) return void (result.textContent = problem);
      result.className = 's3-status';
      result.textContent = 'Testing…';
      const probe = new S3(() => c);
      try {
        const head = await probe.head();
        result.textContent = head ? '✓ Connected. There’s already a sync file in the bucket.' : '✓ Connected. The bucket is ready, the file is created on the first sync.';
      } catch (err) {
        result.className = 's3-status error';
        result.textContent = (err as Error).message;
      }
    });
    const save = button('Save', 'btn primary', async () => {
      const problem = validate();
      if (problem) return ctx.ui.toast(problem, 'error');
      await s.set('config', c);
      editing = false;
      set({ config: c, configured: true, status: 'idle', message: undefined });
      void runSync();
    });
    const actions = h('div', { class: 's3-row' }, save, test);
    if (state.configured)
      actions.append(
        button('Cancel', 'btn', () => {
          editing = false;
          listeners.forEach((fn) => fn());
        }),
      );
    if (state.configured)
      actions.append(
        button('Disconnect', 'btn danger-text', async () => {
          if (!(await ctx.ui.confirm({ title: 'Disconnect from S3?', message: 'Syncing stops and the keys are removed from this computer. Your boards here and the file in the bucket are kept.', confirmLabel: 'Disconnect' }))) return;
          for (const k of ['config', 'memory', 'conflict']) await s.delete(k);
          editing = true;
          set({ config: { ...DEFAULTS }, configured: false, memory: {}, status: 'idle', message: undefined });
        }),
      );

    return card(
      h('b', {}, state.configured ? 'Bucket settings' : 'Connect your bucket'),
      h('label', { class: 's3-field' }, h('span', {}, 'Storage'), provider, providerHint),
      h('div', { class: 's3-grid' }, endpoint.wrap, region.wrap, bucket.wrap, key.wrap, access.wrap, secret.wrap),
      token.wrap,
      pathLabel,
      h('p', { class: 's3-muted' }, 'Use keys that can only read and write this bucket. They’re saved in the plugin’s settings file on this computer.'),
      actions,
      result,
    );
  }

  function corsCard(collapsed = false) {
    const pre = h('pre', { class: 's3-code' }, CORS_JSON);
    const copy = button('Copy', 'btn sm', async () => {
      await navigator.clipboard.writeText(CORS_JSON);
      ctx.ui.toast('CORS rules copied');
    });
    const body: (Node | string)[] = [
      h('p', { class: 's3-muted' }, 'Boardpond talks to your bucket straight from the app, so the bucket must allow it with a CORS rule. Add this in your bucket’s settings: AWS S3 → Permissions → Cross-origin resource sharing; R2 → Settings → CORS policy; B2 → Bucket settings → CORS rules (custom).'),
      pre,
      h('div', { class: 's3-row' }, copy),
      h('p', { class: 's3-muted' }, 'It only lets apps send requests that are signed with your keys. Without valid keys, nothing can be read or written.'),
    ];
    if (!collapsed) return card(h('b', {}, 'Bucket CORS rule (one-time)'), ...body);
    const d = h('details', { class: 's3-card' });
    d.append(h('summary', {}, 'Bucket CORS rule'), ...body);
    return d;
  }
}

/* ---------------------------------- DOM ----------------------------------- */

function h(tag: string, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

function button(label: string, cls: string, onClick: () => void | Promise<void>) {
  const b = h('button', { class: cls, type: 'button' }, label) as HTMLButtonElement;
  b.onclick = () => void onClick();
  return b;
}

function card(...children: (Node | string)[]) {
  return h('div', { class: 's3-card' }, ...children);
}

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  return new Date(t).toLocaleString();
}

function style() {
  return h(
    'style',
    {},
    `.s3{padding:28px 32px 48px;max-width:760px;margin:0 auto}
.s3 h1{font-size:22px;margin:0 0 6px;letter-spacing:-.02em}
.s3-muted{color:var(--muted);font-size:13px;margin:2px 0 6px}
.s3-card{border:1px solid var(--border);background:var(--surface);border-radius:12px;padding:16px;margin-top:14px;display:flex;flex-direction:column;gap:10px}
.s3-card summary{cursor:pointer;font-weight:600}
.s3-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.s3-between{justify-content:space-between}
.s3-target .s3-muted{margin:0}
.s3-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}
.s3-field{display:flex;flex-direction:column;gap:4px;font-size:12.5px;font-weight:600;color:var(--text-2)}
.s3-field small{font-weight:400}
.s3-check{display:flex;gap:6px;align-items:center;font-size:13px;color:var(--text-2)}
.s3-status{font-size:12.5px;color:var(--muted)}
.s3-status.error{color:var(--danger)}
.s3-input{height:34px;border:1px solid var(--border-strong);border-radius:8px;padding:0 10px;background:var(--page);color:var(--text);font:inherit;font-size:13px;font-weight:400}
.s3-code{margin:0;padding:12px;border-radius:8px;background:var(--page);border:1px solid var(--border);font:12px/1.5 var(--mono, monospace);overflow:auto}
.danger-text{color:var(--danger)}
@media (max-width:640px){.s3-grid{grid-template-columns:1fr}}`,
  );
}
