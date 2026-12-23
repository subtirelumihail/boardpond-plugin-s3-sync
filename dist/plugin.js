// src/s3.ts
var S3Error = class extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
};
var enc = new TextEncoder();
var hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
var sha256Hex = async (data) => hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}
var uriEncode = (part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
var encodeKey = (key) => key.split("/").map(uriEncode).join("/");
function objectUrl(c) {
  const key = encodeKey(c.key.replace(/^\/+/, ""));
  if (!c.endpoint.trim()) {
    if (c.pathStyle || c.bucket.includes(".")) return new URL(`https://s3.${c.region}.amazonaws.com/${encodeURIComponent(c.bucket)}/${key}`);
    return new URL(`https://${c.bucket}.s3.${c.region}.amazonaws.com/${key}`);
  }
  const base = new URL(c.endpoint.trim().replace(/\/+$/, ""));
  if (c.pathStyle) return new URL(`${base.origin}${base.pathname.replace(/\/$/, "")}/${encodeURIComponent(c.bucket)}/${key}`);
  return new URL(`${base.protocol}//${c.bucket}.${base.host}${base.pathname.replace(/\/$/, "")}/${key}`);
}
async function sign(i) {
  const now = i.date ?? /* @__PURE__ */ new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers = {
    host: i.url.host,
    "x-amz-content-sha256": i.payloadHash,
    "x-amz-date": amzDate,
    ...i.sessionToken ? { "x-amz-security-token": i.sessionToken } : {},
    ...Object.fromEntries(Object.entries(i.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n].trim().replace(/\s+/g, " ")}
`).join("");
  const signedHeaders = names.join(";");
  const query = [...i.url.searchParams.entries()].map(([k, v]) => [uriEncode(k), uriEncode(v)]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join("&");
  const path = (i.url.pathname || "/").split("/").map((seg) => uriEncode(decodeURIComponent(seg))).join("/");
  const canonicalRequest = [i.method, path, query, canonicalHeaders, signedHeaders, i.payloadHash].join("\n");
  const scope = `${day}/${i.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
  let key = await hmac(enc.encode("AWS4" + i.secretAccessKey), day);
  for (const part of [i.region, "s3", "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, stringToSign));
  const { host: _host, ...send } = headers;
  return { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}
var S3 = class {
  constructor(config) {
    this.config = config;
  }
  async request(method, body) {
    const c = this.config();
    const url = objectUrl(c);
    const bytes = body === void 0 ? void 0 : enc.encode(body);
    const extra = bytes ? { "content-type": "application/json" } : {};
    const headers = await sign({ method, url, region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken || void 0, headers: extra, payloadHash: await sha256Hex(bytes ?? "") });
    let res;
    try {
      res = await fetch(url, { method, headers, body: bytes, cache: "no-store" });
    } catch {
      throw new S3Error(`Couldn\u2019t reach ${url.host}. Check the endpoint and region, and that the bucket\u2019s CORS rules allow Boardpond (see Setup).`, 0);
    }
    if (!res.ok && !(method === "HEAD" && res.status === 404) && !(method === "GET" && res.status === 404)) throw new S3Error(await describe(res), res.status);
    return res;
  }
  /** The sync file's version, or null if it doesn't exist yet. */
  async head() {
    const res = await this.request("HEAD");
    if (res.status === 404) return null;
    return remote(res);
  }
  async get() {
    const res = await this.request("GET");
    if (res.status === 404) return null;
    return { text: await res.text(), object: remote(res) };
  }
  async put(text) {
    const res = await this.request("PUT", text);
    const etag = res.headers.get("etag");
    if (etag) return { etag, lastModified: res.headers.get("last-modified") ?? void 0 };
    const after = await this.head();
    if (!after) throw new S3Error("The upload finished but the file isn\u2019t in the bucket", 0);
    return after;
  }
};
function remote(res) {
  const etag = res.headers.get("etag");
  if (!etag) throw new S3Error('S3 didn\u2019t share the file\u2019s ETag with Boardpond. Add "ETag" to ExposeHeaders in the bucket\u2019s CORS rules (see Setup).', res.status);
  return { etag, lastModified: res.headers.get("last-modified") ?? void 0 };
}
async function describe(res) {
  const text = await res.text().catch(() => "");
  const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
  const message = /<Message>([^<]+)<\/Message>/.exec(text)?.[1];
  const hints = {
    InvalidAccessKeyId: "The access key ID is wrong.",
    SignatureDoesNotMatch: "The secret access key is wrong, or the region doesn\u2019t match the bucket.",
    AccessDenied: "These keys aren\u2019t allowed to read and write this bucket.",
    NoSuchBucket: "There is no bucket with that name.",
    AuthorizationHeaderMalformed: "The region doesn\u2019t match the bucket.",
    PermanentRedirect: "The bucket is in another region."
  };
  if (code && hints[code]) return `${hints[code]} (${code})`;
  if (res.status === 403) return "Access denied. Check the keys and the bucket\u2019s permissions.";
  return `S3 error ${res.status}${code ? `: ${code}` : ""}${message ? `. ${message}` : ""}`;
}

// src/sync.ts
var boards = (d) => ({ projects: d.projects, stories: d.stories, epics: d.epics, notes: d.notes });
async function hashData(d) {
  const bytes = new TextEncoder().encode(JSON.stringify(boards(d)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
var SyncEngine = class {
  constructor(ctx, s3, target, memory, remember) {
    this.ctx = ctx;
    this.s3 = s3;
    this.target = target;
    this.memory = memory;
    this.remember = remember;
  }
  busy = false;
  get running() {
    return this.busy;
  }
  /** What would a sync do, without changing anything? Used to light up the Sync button. */
  async pending() {
    const mem = this.current();
    const localHash = await hashData(this.ctx.app.store.getState().data);
    const remote2 = await this.s3.head();
    return { outgoing: localHash !== mem.localHash, incoming: !!remote2 && remote2.etag !== mem.etag };
  }
  /**
   * force: 'upload' overwrites the bucket with this computer's boards, 'download' replaces this
   * computer's boards with the bucket's. Without force, only the safe direction is taken.
   */
  async sync(force) {
    if (this.busy) return "up-to-date";
    this.busy = true;
    try {
      const mem = this.current();
      const data = this.ctx.app.store.getState().data;
      const localHash = await hashData(data);
      const remote2 = await this.s3.head();
      if (!remote2) {
        if (force === "download") throw new Error("There\u2019s nothing in the bucket to download yet");
        return await this.upload(data, localHash);
      }
      if (force === "upload") return await this.upload(data, localHash);
      if (force === "download") return await this.download();
      const remoteChanged = remote2.etag !== mem.etag;
      const localChanged = localHash !== mem.localHash;
      if (!remoteChanged && !localChanged) {
        await this.remember({ ...mem, lastSyncAt: Date.now() });
        return "up-to-date";
      }
      if (!remoteChanged) return await this.upload(data, localHash);
      const got = await this.s3.get();
      if (!got) return await this.upload(data, localHash);
      const remoteData = parse(got.text).data;
      const remoteHash = await hashData({ ...data, ...remoteData });
      if (remoteHash === localHash) {
        await this.remember({ target: this.target(), etag: got.object.etag, localHash, lastSyncAt: Date.now() });
        return "up-to-date";
      }
      if (!localChanged && mem.localHash) return await this.apply(got.object, remoteData);
      return "conflict";
    } finally {
      this.busy = false;
    }
  }
  /** The memory, or a blank one if it was for another bucket or file. */
  current() {
    const mem = this.memory();
    return mem.target === this.target() ? mem : {};
  }
  async upload(data, localHash) {
    const file = { format: "boardpond-sync", version: 1, savedAt: (/* @__PURE__ */ new Date()).toISOString(), data: boards(data) };
    const object = await this.s3.put(JSON.stringify(file));
    await this.remember({ target: this.target(), etag: object.etag, localHash, lastSyncAt: Date.now() });
    return "uploaded";
  }
  async download() {
    const got = await this.s3.get();
    if (!got) throw new Error("There\u2019s nothing in the bucket to download yet");
    return this.apply(got.object, parse(got.text).data);
  }
  async apply(object, remoteData) {
    const store = this.ctx.app.store.getState();
    store.replaceData({ ...store.data, ...remoteData, version: 1, settings: store.data.settings });
    const localHash = await hashData(this.ctx.app.store.getState().data);
    await this.remember({ target: this.target(), etag: object.etag, localHash, lastSyncAt: Date.now() });
    return "downloaded";
  }
};
function parse(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error("The file in the bucket is not valid JSON");
  }
  if (j?.format !== "boardpond-sync" || !j.data || !Array.isArray(j.data.projects)) throw new Error("The file in the bucket is not a Boardpond sync file");
  return j;
}

// src/main.ts
var AUTO_DELAY_MS = 15e3;
var POLL_MS = 5 * 6e4;
var CHECK_MS = 6e4;
var DEFAULTS = { endpoint: "", region: "us-east-1", bucket: "", key: "boardpond/boardpond-sync.json", accessKeyId: "", secretAccessKey: "", sessionToken: "", pathStyle: false };
var PROVIDERS = [
  { id: "aws", name: "AWS S3", endpoint: "", region: "us-east-1", pathStyle: false, hint: "Leave the endpoint empty and use your bucket\u2019s region." },
  { id: "r2", name: "Cloudflare R2", endpoint: "https://<account-id>.r2.cloudflarestorage.com", region: "auto", pathStyle: true, hint: "Find the account ID in the R2 dashboard. Region is \u201Cauto\u201D." },
  { id: "b2", name: "Backblaze B2", endpoint: "https://s3.<region>.backblazeb2.com", region: "us-west-004", pathStyle: true, hint: "Use the bucket\u2019s S3 endpoint and its region (e.g. us-west-004)." },
  { id: "other", name: "Other (MinIO, Wasabi, Spaces\u2026)", endpoint: "https://", region: "us-east-1", pathStyle: true, hint: "Use your service\u2019s S3 endpoint and region." }
];
var CORS_JSON = JSON.stringify([{ AllowedOrigins: ["*"], AllowedMethods: ["GET", "PUT", "HEAD"], AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 }], null, 2);
function activate(ctx) {
  const s = ctx.storage;
  const saved = s.get("config");
  const state = {
    config: { ...DEFAULTS, ...saved },
    configured: !!saved?.bucket && !!saved.accessKeyId,
    memory: s.get("memory") ?? {},
    autoSync: s.get("autoSync") ?? true,
    status: s.get("conflict") ? "conflict" : "idle",
    pending: { outgoing: false, incoming: false }
  };
  const listeners = /* @__PURE__ */ new Set();
  const set = (patch) => {
    Object.assign(state, patch);
    listeners.forEach((fn) => fn());
    refreshButton();
  };
  const s3 = new S3(() => state.config);
  const target = () => `${state.config.endpoint}|${state.config.bucket}|${state.config.key}`;
  const engine = new SyncEngine(ctx, s3, target, () => state.memory, async (m) => {
    state.memory = m;
    await s.set("memory", m);
  });
  const syncButton = ctx.ui.registerSyncButton({ label: "S3", onSync: () => runSync() });
  function refreshButton() {
    const b = {
      hidden: !state.configured,
      busy: state.status === "syncing",
      outgoing: state.pending.outgoing ? 1 : 0,
      incoming: state.pending.incoming ? 1 : 0,
      lastSync: state.memory.lastSyncAt ?? null,
      error: state.status === "error" ? state.message : state.status === "conflict" ? "Both sides changed: open S3 Sync to choose" : null,
      details: [`${state.config.bucket}/${state.config.key}`]
    };
    syncButton.update(b);
  }
  async function checkPending() {
    if (!state.configured || engine.running) return;
    try {
      set({ pending: await engine.pending() });
    } catch {
    }
  }
  const describe2 = {
    uploaded: "Uploaded your boards to the bucket",
    downloaded: "Downloaded the latest boards from the bucket",
    "up-to-date": "Everything is up to date",
    conflict: "Both this computer and the bucket changed since the last sync"
  };
  async function runSync(force, quiet = false) {
    if (!state.configured || engine.running) return;
    set({ status: "syncing", message: void 0 });
    try {
      const outcome = await engine.sync(force);
      await s.set("conflict", outcome === "conflict");
      set({ status: outcome === "conflict" ? "conflict" : "idle", message: describe2[outcome], pending: outcome === "conflict" ? { outgoing: true, incoming: true } : { outgoing: false, incoming: false } });
      if (outcome === "downloaded" || !quiet && outcome !== "up-to-date") ctx.ui.toast(`S3: ${describe2[outcome]}`, outcome === "conflict" ? "error" : "info");
    } catch (err) {
      set({ status: "error", message: err.message });
      if (!quiet) ctx.ui.toast(err.message, "error");
    }
  }
  let timer;
  let checkTimer;
  const autoAllowed = () => state.autoSync && state.configured && state.status !== "conflict";
  const unsubscribe = ctx.app.store.subscribe((st, prev) => {
    const d = st.data, p = prev.data;
    if (d === p || d.projects === p.projects && d.stories === p.stories && d.epics === p.epics && d.notes === p.notes) return;
    if (!state.configured) return;
    if (!state.pending.outgoing) set({ pending: { ...state.pending, outgoing: true } });
    if (autoAllowed()) {
      clearTimeout(timer);
      timer = setTimeout(() => void runSync(void 0, true), AUTO_DELAY_MS);
    } else {
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => void checkPending(), 2e3);
    }
  });
  const poll = setInterval(() => {
    if (autoAllowed()) {
      if (Date.now() - (state.memory.lastSyncAt ?? 0) >= POLL_MS) void runSync(void 0, true);
    } else void checkPending();
  }, CHECK_MS);
  const startup = setTimeout(() => autoAllowed() ? void runSync(void 0, true) : void checkPending(), 3e3);
  ctx.onDispose(() => {
    unsubscribe();
    clearTimeout(timer);
    clearTimeout(checkTimer);
    clearTimeout(startup);
    clearInterval(poll);
    syncButton.dispose();
  });
  refreshButton();
  ctx.ui.registerView({
    id: "settings",
    title: "S3 Sync",
    icon: "\u{1FAA3}",
    mount(el) {
      const render = () => el.replaceChildren(view());
      listeners.add(render);
      render();
      const tick = setInterval(render, 3e4);
      return () => {
        listeners.delete(render);
        clearInterval(tick);
      };
    }
  });
  let editing = !state.configured;
  function view() {
    const root = h("div", { class: "s3" });
    root.append(style());
    root.append(
      h("h1", {}, "\u{1FAA3} S3 Sync"),
      h("p", { class: "s3-muted" }, "Keeps your projects, stories, epics and notes in one file in your own S3 bucket. Works with AWS S3, Cloudflare R2, Backblaze B2, MinIO and other S3-compatible storage. Point other computers at the same bucket to keep them in sync.")
    );
    if (editing) {
      root.append(configCard(), corsCard());
      return root;
    }
    const c = state.config;
    const where = h("div", { class: "s3-target" }, h("b", {}, c.bucket), h("div", { class: "s3-muted" }, `${c.key} \xB7 ${c.endpoint ? new URL(c.endpoint).host : `AWS ${c.region}`}`));
    const edit = button("Edit", "btn sm", () => {
      editing = true;
      listeners.forEach((fn) => fn());
    });
    const syncBtn = button(state.status === "syncing" ? "Syncing\u2026" : "Sync now", "btn primary", () => void runSync());
    syncBtn.disabled = state.status === "syncing";
    const auto = h("label", { class: "s3-check" });
    const box = h("input", { type: "checkbox" });
    box.checked = state.autoSync;
    box.onchange = async () => {
      await s.set("autoSync", box.checked);
      set({ autoSync: box.checked });
      if (box.checked) void runSync(void 0, true);
    };
    auto.append(box, " Sync automatically (after changes and every 5 minutes)");
    const hint = h("p", { class: "s3-muted" }, state.autoSync ? "" : "Manual mode: press Sync in the sidebar (above Settings) when it shows changes.");
    root.append(card(h("div", { class: "s3-row s3-between" }, where, edit), h("div", { class: "s3-row" }, syncBtn, auto), hint, statusLine()));
    if (state.status === "conflict") {
      root.append(
        card(
          h("b", {}, "\u26A0\uFE0F Choose which version to keep"),
          h("p", { class: "s3-muted" }, "Your boards changed on this computer and in the bucket (probably from another computer) since the last sync. Automatic sync is paused until you choose."),
          h("div", { class: "s3-row" }, button("Keep this computer\u2019s boards", "btn", () => void forceUpload()), button("Use the bucket\u2019s version", "btn", () => void forceDownload()))
        )
      );
    }
    const adv = h("details", { class: "s3-card" });
    adv.append(
      h("summary", {}, "Advanced"),
      h("p", { class: "s3-muted" }, "Replace one side with the other, whatever changed."),
      h("div", { class: "s3-row" }, button("Upload (overwrite the bucket)", "btn sm", () => void forceUpload()), button("Download (replace this computer)", "btn sm", () => void forceDownload()))
    );
    root.append(adv, corsCard(true));
    return root;
  }
  async function forceUpload() {
    if (await ctx.ui.confirm({ title: "Upload this computer\u2019s boards?", message: "The file in the bucket is replaced with the boards on this computer.", confirmLabel: "Upload" })) await runSync("upload");
  }
  async function forceDownload() {
    if (await ctx.ui.confirm({ title: "Replace this computer\u2019s boards?", message: "All projects, stories, epics and notes on this computer are replaced with the copy from the bucket. Tip: export a backup first (Settings \u2192 Export).", confirmLabel: "Replace", danger: true })) await runSync("download");
  }
  function statusLine() {
    const m = state.memory.lastSyncAt && state.memory.target === target() ? `Last synced ${ago(state.memory.lastSyncAt)}.` : "Not synced yet.";
    return h("div", { class: state.status === "error" ? "s3-status error" : "s3-status" }, state.message ? `${state.message}. ` : "", m);
  }
  function configCard() {
    const c = { ...state.config };
    const field = (label, key2, opts = {}) => {
      const input = h("input", { class: "s3-input", placeholder: opts.placeholder ?? "", type: opts.type ?? "text", autocomplete: "off", spellcheck: "false" });
      input.value = String(c[key2] ?? "");
      input.oninput = () => c[key2] = input.value.trim();
      const wrap = h("label", { class: "s3-field" }, h("span", {}, label), input);
      if (opts.help) wrap.append(h("small", { class: "s3-muted" }, opts.help));
      return { wrap, input };
    };
    const provider = h("select", { class: "s3-input" });
    for (const p of PROVIDERS) provider.append(h("option", { value: p.id }, p.name));
    provider.value = c.endpoint ? c.endpoint.includes("r2.cloudflarestorage") ? "r2" : c.endpoint.includes("backblazeb2") ? "b2" : "other" : "aws";
    const providerHint = h("small", { class: "s3-muted" }, PROVIDERS.find((p) => p.id === provider.value).hint);
    const endpoint = field("Endpoint", "endpoint", { placeholder: "Empty for AWS" });
    const region = field("Region", "region", { placeholder: "us-east-1" });
    const bucket = field("Bucket", "bucket", { placeholder: "my-boardpond-bucket" });
    const key = field("File path in the bucket", "key", { placeholder: "boardpond/boardpond-sync.json" });
    const access = field("Access key ID", "accessKeyId");
    const secret = field("Secret access key", "secretAccessKey", { type: "password" });
    const token = field("Session token (optional)", "sessionToken", { type: "password", help: "Only for temporary credentials." });
    const pathStyle = h("input", { type: "checkbox" });
    pathStyle.checked = c.pathStyle;
    pathStyle.onchange = () => c.pathStyle = pathStyle.checked;
    const pathLabel = h("label", { class: "s3-check" }, pathStyle, " Path-style URLs (endpoint/bucket/file). Most non-AWS services need this.");
    provider.onchange = () => {
      const p = PROVIDERS.find((x) => x.id === provider.value);
      c.endpoint = p.endpoint;
      c.region = p.region;
      c.pathStyle = p.pathStyle;
      endpoint.input.value = p.endpoint;
      region.input.value = p.region;
      pathStyle.checked = p.pathStyle;
      providerHint.textContent = p.hint;
    };
    const result = h("div", { class: "s3-status" });
    const validate = () => {
      if (!c.bucket || !c.accessKeyId || !c.secretAccessKey || !c.region || !c.key) return "Fill in the bucket, region, file path and both keys";
      if (c.endpoint && (c.endpoint.includes("<") || !/^https?:\/\/[^/]+/.test(c.endpoint))) return "The endpoint should look like https://host";
      return null;
    };
    const test = button("Test connection", "btn", async () => {
      const problem = validate();
      if (problem) return void (result.textContent = problem);
      result.className = "s3-status";
      result.textContent = "Testing\u2026";
      const probe = new S3(() => c);
      try {
        const head = await probe.head();
        result.textContent = head ? "\u2713 Connected. There\u2019s already a sync file in the bucket." : "\u2713 Connected. The bucket is ready, the file is created on the first sync.";
      } catch (err) {
        result.className = "s3-status error";
        result.textContent = err.message;
      }
    });
    const save = button("Save", "btn primary", async () => {
      const problem = validate();
      if (problem) return ctx.ui.toast(problem, "error");
      await s.set("config", c);
      editing = false;
      set({ config: c, configured: true, status: "idle", message: void 0 });
      void runSync();
    });
    const actions = h("div", { class: "s3-row" }, save, test);
    if (state.configured)
      actions.append(
        button("Cancel", "btn", () => {
          editing = false;
          listeners.forEach((fn) => fn());
        })
      );
    if (state.configured)
      actions.append(
        button("Disconnect", "btn danger-text", async () => {
          if (!await ctx.ui.confirm({ title: "Disconnect from S3?", message: "Syncing stops and the keys are removed from this computer. Your boards here and the file in the bucket are kept.", confirmLabel: "Disconnect" })) return;
          for (const k of ["config", "memory", "conflict"]) await s.delete(k);
          editing = true;
          set({ config: { ...DEFAULTS }, configured: false, memory: {}, status: "idle", message: void 0 });
        })
      );
    return card(
      h("b", {}, state.configured ? "Bucket settings" : "Connect your bucket"),
      h("label", { class: "s3-field" }, h("span", {}, "Storage"), provider, providerHint),
      h("div", { class: "s3-grid" }, endpoint.wrap, region.wrap, bucket.wrap, key.wrap, access.wrap, secret.wrap),
      token.wrap,
      pathLabel,
      h("p", { class: "s3-muted" }, "Use keys that can only read and write this bucket. They\u2019re saved in the plugin\u2019s settings file on this computer."),
      actions,
      result
    );
  }
  function corsCard(collapsed = false) {
    const pre = h("pre", { class: "s3-code" }, CORS_JSON);
    const copy = button("Copy", "btn sm", async () => {
      await navigator.clipboard.writeText(CORS_JSON);
      ctx.ui.toast("CORS rules copied");
    });
    const body = [
      h("p", { class: "s3-muted" }, "Boardpond talks to your bucket straight from the app, so the bucket must allow it with a CORS rule. Add this in your bucket\u2019s settings: AWS S3 \u2192 Permissions \u2192 Cross-origin resource sharing; R2 \u2192 Settings \u2192 CORS policy; B2 \u2192 Bucket settings \u2192 CORS rules (custom)."),
      pre,
      h("div", { class: "s3-row" }, copy),
      h("p", { class: "s3-muted" }, "It only lets apps send requests that are signed with your keys. Without valid keys, nothing can be read or written.")
    ];
    if (!collapsed) return card(h("b", {}, "Bucket CORS rule (one-time)"), ...body);
    const d = h("details", { class: "s3-card" });
    d.append(h("summary", {}, "Bucket CORS rule"), ...body);
    return d;
  }
}
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}
function button(label, cls, onClick) {
  const b = h("button", { class: cls, type: "button" }, label);
  b.onclick = () => void onClick();
  return b;
}
function card(...children) {
  return h("div", { class: "s3-card" }, ...children);
}
function ago(t) {
  const s = Math.round((Date.now() - t) / 1e3);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  return new Date(t).toLocaleString();
}
function style() {
  return h(
    "style",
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
@media (max-width:640px){.s3-grid{grid-template-columns:1fr}}`
  );
}
export {
  activate
};
