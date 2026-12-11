# The MovieBox proxy, outside Supabase

`supabase/functions/tv-hindi` is the MovieBox source: TMDB for the title,
MovieBox for the Hindi dub, and a `kind=stream` branch that proxies the file
with the Referer the CDN demands. Every byte of a film goes through whichever
service runs it, and Supabase Edge Functions do not cache — so a 1.4 GB film is
1.4 GB of Supabase egress per playback.

This folder is that same function, deployed somewhere else.

## Where it can run

The CDN (`bcdnxw.hakunaymatata.com`) blocks by IP range, and the answer is not
the same everywhere:

| Host | Egress IP | CDN answer |
|---|---|---|
| Supabase (Deno Deploy) | GCP | ✅ 206 |
| A residential connection | — | ✅ 206 |
| Render (AWS Oregon) | `74.220.48.202` | ❌ **426** |
| Cloudflare Workers | Cloudflare | ❌ **429** |
| Jina Reader (GCP) | GCP | ✅ 429 without Referer — the IP is allowed |

So: **GCP is allowed, AWS and Cloudflare are not.** That rules out Render,
Vercel, Netlify and Cloudflare Workers for the stream.

## Google Cloud Run (GCP, free tier)

The container in this folder is the whole service.

```sh
gcloud run deploy pingo-moviebox \
  --source services/moviebox-proxy \
  --region asia-south1 \
  --allow-unauthenticated \
  --port 8080
```

Cloud Run sets `PORT`; the server reads it. No `TMDB_TOKEN` is needed — the
service borrows Supabase's `tmdb` function for the title lookup.

## A non-AWS VPS (Oracle free tier, DigitalOcean, Hetzner)

```sh
docker build -t pingo-moviebox services/moviebox-proxy
docker run -d --restart unless-stopped -p 8080:8080 -e PORT=8080 pingo-moviebox
```

Put it behind Caddy/nginx for TLS, or use the host's own HTTPS. The CDN allows
residential and most non-AWS ranges; test `/debug` first.

## Render (deployed, but the stream is blocked)

`render.yaml` still describes the service, and `server.mjs` is a Node port of
the same function. It resolves titles correctly, but `/stream` answers
`upstream 426` because the CDN blocks Render's AWS egress. Keep it only if the
CDN's policy changes.

## Local

```sh
cd services/moviebox-proxy
node server.mjs
# or, the Deno original:
deno run --allow-net --allow-env ../../supabase/functions/tv-hindi/index.ts
```
