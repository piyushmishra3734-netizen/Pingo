# Pingo TV — how the sources work

Read this before touching `TvStreamPlayer.tsx`, `TvHlsPlayer.tsx`,
`sourceProbe.ts` or the provider list. Every rule below exists because it was
broken in production first, and the bug was reported by a viewer, not by a test.

---

## The two kinds of source

| kind | what it is | what we know |
|---|---|---|
| `iframe` (default) | somebody else's player page, handed the whole rectangle | only that the host answered. Nothing inside is readable |
| `hls` | a resolver returns a `.m3u8` and `TvHlsPlayer` plays it | almost everything: the episode, its duration, its audio tracks, its codecs |

The `hls` sources come from FrameXTV's API (`edge2.framextv.app`; the old
`api.framextv.tech` still answers). They are the better ones when they work — no
page, so no pop-unders — and the worse ones when they lie, which they do often.
Both kinds stay in the lineup on purpose: the iframes carry the libraries the
resolver does not (Indian TV, new episodes).

FrameXTV's embed page (`framextv.app/embed/...`) calls the same API and gets
direct HLS streams; the watch page's `vidfast.vc` iframe is a separate, protected
player. The API refuses the Pingo origin and answers a bumper unless the request
carries browser fetch metadata (`sec-fetch-mode: cors`). A browser cannot hide
its Origin, so the API, its playlists and its segments go through the `pingo-tv`
worker (`/fx`), which asks with the headers FrameXTV wants. The worker rewrites
playlist URLs so gated segments come back through it too; direct CDNs
(`img.hscow.com`, `img1.hscow.com`) are left alone. Local dev on
`http://localhost` is allowed by FrameXTV and works without the proxy.

---

## The invariants

These are the bugs. Do not undo them.

### 1. Never block the player on the probe

The probe runs in parallel with the player. If `activeStream` exists, the player
is mounted and playing *while the remaining sources are still being asked*.
The previous version gated rendering on a "probing" flag, and the result was a
source marked ready with no `<video>` element at all.

### 2. A source is only `ready` when the answer can be played

`probeResolver` walks **every** source the provider returns and requires all of:

- it is an m3u8 (`#EXTM3U`)
- its segments are not images (`playlistIsImages`) — several providers answer
  with a 200 m3u8 whose 2000+ segments are `.jpg`; that is a preview slideshow,
  it plays as a spinner that retries forever
- at least one variant says `avc1` (`playlistIsPlayable`) — Chrome on Windows
  cannot decode HEVC, and these servers offer 4K HEVC first
- the first segment answers a range request (only a definite "no" counts — a
  timeout is not evidence of a dead source)

### 3. A slow source is not a dead source

Barbarian needs ~11s because its source list has to be walked. The probe budget
was 9s, so it timed out and was recorded empty — every provider read as dead
while the same check passed from a script. The only difference was the clock.
Budgets: 18s per provider, 6s for the segment check.

### 4. Never swap a source that is playing

`onPlaying` sets `playingRef`. After it, the automatic choice is frozen:
a new playlist starts at 0:00, which the viewer sees as the film restarting.
`manualPickRef` (set only by tapping a source) is what stops the automatic
choice; a stray click anywhere must not.

### 5. Playback has to actually start

`<video>` with `autoPlay muted`. Browsers silently refuse unmuted autoplay
without a gesture: the manifest parses, the duration fills the timeline, and the
frame stays black — "it shows the length but the video never plays". `play()` is
also called on `canplay` / `loadeddata`, and the first tap or key press unmutes.

### 6. hls.js first, native second

`canPlayType('application/vnd.apple.mpegurl')` answers **"maybe" in Chrome on
Windows**, which has no HLS demuxer at all. Native playback is the fallback for
browsers without MediaSource (Safari), never the first choice.

### 7. Pin a decodable level

`hls.currentLevel` is set to the best `avc1` variant after `MANIFEST_PARSED`.
Left to ABR, hls.js picks the highest bandwidth, which is the HEVC one, and the
element reports `MEDIA_ERR_SRC_NOT_SUPPORTED` (code 4).

### 8. The finding screen must have an exit

`settled` starts false and normally clears when the stream reports playing. But
every source can fail to reach that, and the screen then never clears — reported
as "stuck on finding the best provider". Two escape hatches:

- if the probes are in and none is `ready`, settle immediately
- in any case, settle after 15s so the player and the source picker are reachable

### 9. Ids are not interchangeable

The resolver answers under its own name (`chorus`); the lineup is keyed
(`fx-chorus`). Re-key at the boundary or every probe reads as unanswered.
Also: the "last source" is remembered **per media type** (`pingo:lastSource:tv`),
because a source good for a film can have no episodes at all.

### 10. A provider is not one stream

`sources[0]` is not the provider. Measured on 3 Idiots and Inception: `polaris`
offered **16 and 37** playable entries, `echo` 3 and 15, and the rest one each.
Taking only the first threw away most of the working capacity.

So the probe keeps up to three playable playlists per provider (`urls`), the
player shows one and advances to the next entry of the same provider when a host
dies, and only then treats the provider as dead. A whole source was being marked
empty because one of its seven servers failed.

---

## Adding a source

1. Prove it answers with the right title before adding it:
   `curl -s <url> | grep -o '<title>[^<]*'`
2. Add an entry to `STREAM_PROVIDERS` with `buildUrl`, and add its id to
   `SOURCE_ORDER` for the media types it can serve. A source missing from an
   order is not offered for that type — that is how VidRock is movie-only.
3. For an `hls` source, also set `kind: 'hls'` and `apiProvider`.
4. Watch it play in the browser before claiming it works. A 200 is not a
   stream; the playlist has to lead to a decodable segment.

### Providers that were tested and removed

Recorded so nobody re-adds them by guesswork:

- **NHD Embed** — 403 LiteSpeed, invalid certificate
- **VidLink** — loads, spins forever
- **VidSrc.pm / .pk / .io / .buzz / .live / .ru / .su / 2embed** — the whole
  `vidsrc` family is unreachable from this region (connect timeouts, not bad
  paths), and `2embed.cc` embeds it, so it hangs on "Connecting to VidSrc Stream"
- **ApiPlayer** — play button, then never a stream
- **Videasy** — 403 without a Referer, 200 with one, and then a black frame
- **111movies** — parked domain
- **masterembed.\*** — parked; the real one is `embedmaster.link`

### FrameXTV providers (Dec 2026)

The old provider ids (`giant`, `bowler`, `super_barbarian`, `root_rider`,
`musketeer`, `executioner`) are gone from the API. The new ones that play are
`chorus`, `vega`, `cobalt`, `echo`, `polaris`, `sirius` and `aether`. These were
tested and are **not** in the lineup:

- **drift, cygnus, zenith, light** — the playlist's segments are images
  (`.webp`/`.jpg`/`.png`), a slideshow rather than the film
- **vexa** — the first segment is a PDF or an image
- **flux, apex, nebula, ignis, krypton, helios, direct, glacier, solis** — empty
  or down for the titles tested

`chorus` and `polaris` are the new providers that have carried Hindi. Chorus's
`.jpg` segments are actually MPEG-TS video (the bytes start with `0x47`), so the
`playlistIsImages` name check flags them but the byte check accepts them. Its
Inception stream is English-only even though the API's `audioTracks` lists
Hindi — the stream's own PMT is the truth. Polaris carries Hindi as a separate
audio rendition (`#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="hi"`) on Inception and
Dangal, while its API `audioTracks` is empty; the probe reads the master
playlist's audio languages for that.

---

## The Hindi source

The lineup had no working Hindi source left: NHD, VidSrc.pk and ApiPlayer were
all dead, and the resolver's `giant` carried a Hindi track only on some films.
**MovieBox** is the replacement, and it is the one library here that carries a
Hindi dub as its own title — `3 Idiots [Hindi]`, `Dangal [Hindi]`,
`Breaking Bad [Hindi] S5`, `Panchayat [Hindi] S1-S5`. FrameXTV's new `chorus`
provider also carries Hindi on some titles (Breaking Bad S5E16: `hin` + `eng`),
but it is not a replacement for MovieBox.

### It only runs where a local proxy exists

The CDN behind MovieBox blocks datacenter ranges — Render/AWS answers **426**,
Cloudflare **429** — and allows a residential connection. So the source runs
**only** in the shells that can start a proxy on the viewer's own machine:

| Shell | Proxy |
|---|---|
| Electron (`desktop/moviebox-proxy.mjs`) | Node `http` server on `127.0.0.1` |
| Android (`MovieBoxProxyPlugin.java`) | `ServerSocket` + `HttpURLConnection` |
| iOS (`MovieBoxProxyPlugin.swift`) | `NWListener` + `URLSession` |
| Browser | **none** — the source reports empty |

There is deliberately **no Supabase fallback**. The `tv-hindi` function has
been deleted from the project, so a browser cannot spend Supabase egress on a
film and cannot play MovieBox at all. `probeHindiSource` reads
`window.pingoDesktop.movieboxPort` and returns `empty` when it is absent.

The flow, in the shell that has a proxy:

1. The player sends `tmdb_id`, `type`, `season`, `episode` to
   `http://127.0.0.1:<port>`.
2. The proxy asks TMDB for the title (through Supabase's `tmdb` function, a
   few kilobytes).
3. MovieBox is searched by that title, and the best Hindi match is picked —
   exact title first, then the `[Hindi]` marker, then the season range for a
   show. A title that does not match at all is dropped: playing the wrong show
   is worse than playing nothing.
4. `/subject/play` is asked whether that exact episode has a stream. Only a real
   answer is returned; a title that merely exists is not a source.
5. The stream is handed back as a URL on the proxy's own `/stream`, which
   fetches it with the Referer the CDN demands and copies the bytes straight to
   the socket.

### Started early, waited for, and asked in the viewer's language

- The phone's proxy is one shared start (`ensureMovieBoxProxy` in
  `native-proxy.ts`), begun as PINGO TV opens. The probe **waits** for it (up
  to 6 s) instead of reading a port that may not be there yet: a film opened
  before the start had answered used to read as "MovieBox has nothing", and
  only a second try worked. A port that no longer answers (the system closed
  the server while the app slept) is restarted once and asked again.
- On start the proxy fetches MovieBox's guest token in the background and
  keeps it for 20 minutes, so a film does not pay for that round trip.
- MovieBox keeps every dub as its own title: `Leo [Tamil]`, `Leo [Hindi]`,
  `Inception` (no tag: the film's own language). The probe sends `lang`
  (`hi`, `en` or `any`, the viewer's audio choice) and the proxy only
  considers titles in that dub. The app checks the answer's `subject` as well,
  so an older proxy that hands back another dub under the name "Hindi Dub" is
  not used.

### Why a proxy, and not the URL MovieBox returns

MovieBox answers with a signed MP4 URL, and that URL is not playable from a
browser. The CDN answers **429** to a request without the player's own Referer
(`https://<player-host>/spa/videoPlayPage/movies/<detailPath>?...`) and
**206 video/mp4** with it. A `<video>` cannot set a Referer for another origin,
so the local proxy fetches the stream with the Referer the CDN wants and hands
it back with CORS and Range support.

`se` and `ep` are the **absolute** season and episode numbers, which is what the
API expects: on `Breaking Bad [Hindi] S5`, `se=5&ep=16` is the finale (55 min)
and `se=1&ep=1` is the pilot (58 min). A film is `se=0&ep=0`.

### The fallback

If MovieBox has nothing in Hindi, `tv-hindi` answers with the embed the lineup
already trusts (EmbedMaster), marked `type: "embed"`. The player opens a frame
for it instead of a `<video>`, and the probe reports it as `reachable` rather
than `ready` — an embed is a page, not a proven stream.

### Deploying it

```sh
# the proxy
cd workers/tv && npx wrangler deploy

# the function (TMDB_TOKEN is the same secret functions/tmdb uses)
supabase functions deploy tv-hindi --project-ref acuaktbumqtvriqadfcu
supabase secrets set TV_PROXY_URL=https://pingo-tv.<your-subdomain>.workers.dev
```

`TV_PROXY_URL` is optional; it defaults to
`https://pingo-tv.dubesminecraft.workers.dev`.

### The Render proxy (no Supabase egress)

Every byte of a film goes through whichever service proxies it, and Supabase
Edge Functions do not cache (`cf-cache-status: DYNAMIC`). A 1.4 GB film is
1.4 GB of Supabase egress per playback.

`services/moviebox-proxy` is the same code as `tv-hindi`, as a standalone Node
service. Deploy it on Render (the repo's `render.yaml` is a Blueprint for it),
set `TMDB_TOKEN` in the service's Environment tab, then point the web build at
it:

```sh
VITE_MOVIEBOX_PROXY_URL=https://pingo-moviebox.onrender.com
```

With that set, `probeHindiSource` asks the Render service and the Supabase
function is no longer in the path. Leave it empty and the old function is used.

Render's free plan spins down after inactivity, so the first play after a quiet
spell waits for a cold start (~50s). A paid instance removes that.


### What was measured

Against real TMDB ids, on 10 Dec 2026:

| Title | Picked | Quality | Runtime |
|---|---|---|---|
| 3 Idiots | `3 Idiots [Hindi]` | 480p | 10272s (171 min) |
| Dangal | `Dangal [Hindi]` | 1080p | 9639s (161 min) |
| Inception | `Inception [Hindi]` | 480p | 8887s (148 min) |
| Breaking Bad S5E16 | `Breaking Bad [Hindi] S5` | 1080p | 3314s (55 min) |
| Panchayat S3E1 | `Panchayat [Hindi] S1-S5` | 1080p | 2874s (48 min) |
| Khatron Ke Khiladi S15E1 | `Fear Factor: Khatron Ke Khiladi S15 [Hindi]` | 1080p | 4924s |
| Mirzapur S2E1 | `Mirzapur [Hindi]` | 1080p | 3632s |

---

## The NetMirror source

NetMirror is a MovieBox front-end: its search index is MovieBox's catalogue,
and its player is a signed page keyed by the title's `subjectid` and `dp`. It
is asked through `supabase/functions/tv-netmirror`, which is the same shape as
the Hindi source — a TMDB id in, a player URL out.

The flow:

1. The player sends `tmdb_id`, `type`, `season`, `episode`.
2. `tv-netmirror` asks TMDB for the title and the year.
3. NetMirror's search is asked for that title. Its results carry a NetMirror
   id, not a TMDB id, so the detail endpoint is asked for the best few and the
   one whose `tm_id` equals the request wins. A title that does not match at
   all is dropped.
4. The detail carries `subjectid` and `dp`, which is what the player page is
   keyed by.
5. `external.php` is asked for that exact episode, signed with the HMAC the
   site itself uses (`HMAC-SHA256("<tm_id>:<server_time>", "net###@@sss")`).
   That page carries NetMirror's own server list — its player, then VidGold,
   VidVault, VidRift and VidBolt — and falls back to the next server when one
   is empty.

The direct MP4 the `watchbox.php` page hands back is **not** used: it is signed
for that page's own request and answers 429 to a fetch from anywhere else,
including Supabase's network. The embed page is the reliable path, so the
source is reported as `reachable` with an `embedUrl` rather than `ready`.

### Deploying it

```sh
supabase functions deploy tv-netmirror --project-ref acuaktbumqtvriqadfcu
```

`TMDB_TOKEN` is the same secret `functions/tmdb` and `functions/tv-hindi` use.

---

## Testing checklist

- Film, and an episode of a running show (the resolver indexes finished shows
  and not running ones — that gap is real and expected)
- An Indian title — `20453` (3 Idiots), `85518` (Khatron Ke Khiladi)
- The finding screen clears, and does not clear *late* on a working source
- The film does not restart by itself after 20s (source swap)
- `video.error` is null and `currentTime` advances
