# S3 Sync for Boardpond

Keep your [Boardpond](https://boardpond.com) projects, stories, epics and notes in **your own S3 bucket**. Point several computers at the same bucket to keep them in sync.

- Works with **AWS S3** and S3-compatible storage: **Cloudflare R2**, **Backblaze B2**, **MinIO**, Wasabi, DigitalOcean Spaces and others.
- **Automatic or manual.** Sync a few seconds after each change and every 5 minutes, or only when you press **Sync** in the sidebar.
- **No server in between.** The app talks to your bucket directly, with requests signed by your keys (AWS Signature V4). The keys stay on your computer.
- Your boards are one JSON file in the bucket (`boardpond/boardpond-sync.json` by default). App settings such as the theme stay on each computer.

## Install

In Boardpond, open **Plugins**, paste `subtirelumihail/boardpond-plugin-s3-sync` and install it.

Or build it yourself (`npm install && npm run build`), then use **Plugins → Install from folder…** and pick this folder.

## Set up (once)

1. **Create a bucket**, or pick one you already have.
2. **Create keys that can only use that bucket.**
   - AWS: an IAM user with a policy allowing `s3:GetObject` and `s3:PutObject` on `arn:aws:s3:::your-bucket/*`.
   - R2: an API token with *Object Read & Write* for the bucket.
   - B2: an application key restricted to the bucket.
3. **Allow Boardpond in the bucket's CORS rules.** The app sends requests from its own window, so the bucket has to accept them:

   ```json
   [
     {
       "AllowedOrigins": ["*"],
       "AllowedMethods": ["GET", "PUT", "HEAD"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

   Where to add it:
   - AWS: Bucket → Permissions → Cross-origin resource sharing.
   - R2: Bucket → Settings → CORS policy.
   - B2: Bucket settings → CORS rules → custom rules.

   This doesn't open the bucket to anyone. Every request still has to be signed with your keys.
4. **Open Plugins → 🪣 S3 Sync** in Boardpond. Pick your storage, fill in the region, bucket and keys, then click **Test connection** and **Save**.

| Storage | Endpoint | Region | Path-style |
| --- | --- | --- | --- |
| AWS S3 | *(empty)* | your bucket's region, e.g. `eu-central-1` | off |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | `auto` | on |
| Backblaze B2 | `https://s3.<region>.backblazeb2.com` | e.g. `us-west-004` | on |
| MinIO and others | your server's URL | as configured, often `us-east-1` | on |

## How syncing works

The plugin remembers the file's ETag and a hash of your boards from the last sync:

| Since the last sync | What happens |
| --- | --- |
| Only this computer changed | Upload |
| Only the bucket changed (another computer) | Download (replaces this computer's boards) |
| Neither | Nothing |
| **Both** | **Conflict.** Auto sync pauses and you choose *Keep this computer's boards* or *Use the bucket's version* |

It syncs the whole board, not each story separately. If two computers edit at the same time, you pick a side; there's no merge. **Advanced** lets you force an upload or a download.

In manual mode, the **Sync** button above Settings lights up when there's something to send or receive. The plugin checks the bucket about once a minute, which is a single small `HEAD` request.

**Tip:** turn on versioning for the bucket, and every sync keeps the previous copy of your boards.

## Develop

```bash
npm install
npm run dev      # rebuilds dist/plugin.js on change
npm run check    # typecheck, build, tests, manifest check
```

`dist/` is committed, because Boardpond installs the built file straight from GitHub. The tests check the request signing against the examples in the AWS documentation, and the sync decisions against an in-memory bucket.

## License

MIT
