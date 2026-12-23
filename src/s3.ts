/**
 * A tiny S3 client for one object: HEAD, GET and PUT, signed with AWS Signature Version 4.
 * No SDK, only WebCrypto, so the plugin stays one small file.
 * Works with AWS S3 and S3-compatible storage (Cloudflare R2, Backblaze B2, MinIO, Wasabi, DigitalOcean Spaces…).
 */

export interface S3Config {
  /** Leave empty for AWS. For others, e.g. https://<account>.r2.cloudflarestorage.com */
  endpoint: string;
  /** AWS region such as eu-central-1. R2 uses "auto". */
  region: string;
  bucket: string;
  /** Path of the sync file inside the bucket. */
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary credentials only. */
  sessionToken?: string;
  /** Put the bucket in the path (endpoint/bucket/key) instead of the host name. Most non-AWS services need this. */
  pathStyle: boolean;
}

export interface RemoteObject {
  etag: string;
  lastModified?: string;
}

export class S3Error extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
export const sha256Hex = async (data: string | Uint8Array<ArrayBuffer>) => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data));
async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}

/** AWS URI encoding: every byte except A-Z a-z 0-9 - _ . ~ */
const uriEncode = (part: string) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
/** Object keys keep their "/". */
const encodeKey = (key: string) => key.split('/').map(uriEncode).join('/');

/** The URL of the object for this config. */
export function objectUrl(c: S3Config): URL {
  const key = encodeKey(c.key.replace(/^\/+/, ''));
  if (!c.endpoint.trim()) {
    // AWS: virtual-hosted style, unless the bucket name has dots (they break the TLS certificate).
    if (c.pathStyle || c.bucket.includes('.')) return new URL(`https://s3.${c.region}.amazonaws.com/${encodeURIComponent(c.bucket)}/${key}`);
    return new URL(`https://${c.bucket}.s3.${c.region}.amazonaws.com/${key}`);
  }
  const base = new URL(c.endpoint.trim().replace(/\/+$/, ''));
  if (c.pathStyle) return new URL(`${base.origin}${base.pathname.replace(/\/$/, '')}/${encodeURIComponent(c.bucket)}/${key}`);
  return new URL(`${base.protocol}//${c.bucket}.${base.host}${base.pathname.replace(/\/$/, '')}/${key}`);
}

export interface SignInput {
  method: string;
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Extra headers to sign and send (lowercase names). */
  headers?: Record<string, string>;
  payloadHash: string;
  date?: Date;
}

/** Returns the headers to send, including Authorization. Exported for tests. */
export async function sign(i: SignInput): Promise<Record<string, string>> {
  const now = i.date ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20130524T000000Z
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: i.url.host,
    'x-amz-content-sha256': i.payloadHash,
    'x-amz-date': amzDate,
    ...(i.sessionToken ? { 'x-amz-security-token': i.sessionToken } : {}),
    ...Object.fromEntries(Object.entries(i.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...i.url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  // URL keeps some characters (like $) as-is; S3 signs every segment encoded once.
  const path = (i.url.pathname || '/').split('/').map((seg) => uriEncode(decodeURIComponent(seg))).join('/');
  const canonicalRequest = [i.method, path, query, canonicalHeaders, signedHeaders, i.payloadHash].join('\n');
  const scope = `${day}/${i.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  let key: ArrayBuffer = await hmac(enc.encode('AWS4' + i.secretAccessKey), day);
  for (const part of [i.region, 's3', 'aws4_request']) key = await hmac(key, part);
  const signature = hex(await hmac(key, stringToSign));
  const { host: _host, ...send } = headers; // the browser sets Host itself
  return { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

export class S3 {
  constructor(private config: () => S3Config) {}

  private async request(method: 'HEAD' | 'GET' | 'PUT', body?: string): Promise<Response> {
    const c = this.config();
    const url = objectUrl(c);
    const bytes = body === undefined ? undefined : enc.encode(body);
    const extra: Record<string, string> = bytes ? { 'content-type': 'application/json' } : {};
    const headers = await sign({ method, url, region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken || undefined, headers: extra, payloadHash: await sha256Hex(bytes ?? '') });
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: bytes, cache: 'no-store' });
    } catch {
      // fetch only throws (without a status) on network or CORS errors.
      throw new S3Error(`Couldn’t reach ${url.host}. Check the endpoint and region, and that the bucket’s CORS rules allow Boardpond (see Setup).`, 0);
    }
    if (!res.ok && !(method === 'HEAD' && res.status === 404) && !(method === 'GET' && res.status === 404)) throw new S3Error(await describe(res), res.status);
    return res;
  }

  /** The sync file's version, or null if it doesn't exist yet. */
  async head(): Promise<RemoteObject | null> {
    const res = await this.request('HEAD');
    if (res.status === 404) return null;
    return remote(res);
  }

  async get(): Promise<{ text: string; object: RemoteObject } | null> {
    const res = await this.request('GET');
    if (res.status === 404) return null;
    return { text: await res.text(), object: remote(res) };
  }

  async put(text: string): Promise<RemoteObject> {
    const res = await this.request('PUT', text);
    const etag = res.headers.get('etag');
    // Some services don't return an ETag on PUT: ask for it.
    if (etag) return { etag, lastModified: res.headers.get('last-modified') ?? undefined };
    const after = await this.head();
    if (!after) throw new S3Error('The upload finished but the file isn’t in the bucket', 0);
    return after;
  }
}

function remote(res: Response): RemoteObject {
  const etag = res.headers.get('etag');
  if (!etag) throw new S3Error('S3 didn’t share the file’s ETag with Boardpond. Add "ETag" to ExposeHeaders in the bucket’s CORS rules (see Setup).', res.status);
  return { etag, lastModified: res.headers.get('last-modified') ?? undefined };
}

async function describe(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
  const message = /<Message>([^<]+)<\/Message>/.exec(text)?.[1];
  const hints: Record<string, string> = {
    InvalidAccessKeyId: 'The access key ID is wrong.',
    SignatureDoesNotMatch: 'The secret access key is wrong, or the region doesn’t match the bucket.',
    AccessDenied: 'These keys aren’t allowed to read and write this bucket.',
    NoSuchBucket: 'There is no bucket with that name.',
    AuthorizationHeaderMalformed: 'The region doesn’t match the bucket.',
    PermanentRedirect: 'The bucket is in another region.',
  };
  if (code && hints[code]) return `${hints[code]} (${code})`;
  if (res.status === 403) return 'Access denied. Check the keys and the bucket’s permissions.';
  return `S3 error ${res.status}${code ? `: ${code}` : ''}${message ? `. ${message}` : ''}`;
}
