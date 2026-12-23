// Signature V4 against the examples in the AWS docs:
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { objectUrl, sha256Hex, sign } from '../src/s3.ts';

const creds = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1' };
const date = new Date('2013-05-24T00:00:00Z');
const signature = (h: Record<string, string>) => /Signature=([0-9a-f]+)/.exec(h.authorization)![1];

test('GET object (with a Range header)', async () => {
  const h = await sign({ ...creds, method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), headers: { range: 'bytes=0-9' }, payloadHash: await sha256Hex(''), date });
  assert.equal(signature(h), 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.match(h.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,/);
  assert.equal(h.host, undefined, 'the browser sets Host');
});

test('PUT object', async () => {
  const body = 'Welcome to Amazon S3.';
  const h = await sign({
    ...creds,
    method: 'PUT',
    url: new URL('https://examplebucket.s3.amazonaws.com/test$file.text'),
    headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
    payloadHash: await sha256Hex(body),
    date,
  });
  assert.equal(signature(h), '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});

test('object URLs', () => {
  const base = { region: 'eu-central-1', bucket: 'notes', key: 'boardpond/sync file.json', accessKeyId: '', secretAccessKey: '', pathStyle: false };
  assert.equal(objectUrl({ ...base, endpoint: '' }).href, 'https://notes.s3.eu-central-1.amazonaws.com/boardpond/sync%20file.json');
  assert.equal(objectUrl({ ...base, endpoint: '', bucket: 'my.notes' }).href, 'https://s3.eu-central-1.amazonaws.com/my.notes/boardpond/sync%20file.json');
  assert.equal(objectUrl({ ...base, endpoint: 'https://abc.r2.cloudflarestorage.com/', region: 'auto', pathStyle: true }).href, 'https://abc.r2.cloudflarestorage.com/notes/boardpond/sync%20file.json');
  assert.equal(objectUrl({ ...base, endpoint: 'http://localhost:9000', pathStyle: true, key: '/a(b).json' }).href, 'http://localhost:9000/notes/a%28b%29.json');
});
