# Moving PINGO to another Supabase project

## Moving again (the second move, from `gpijpmepzowwhvgkriqu`)

The scripts here were written for the first move and now take the projects as
settings instead of naming them. Everything below the line further down is the
record of the first move and still explains *why* each step exists; this part
is only what changed for the next one.

1. **Make the new project** (same region, `ap-south-1`). Do **not** run any
   `alter default privileges ... grant all` on it before restoring (see 3b).
2. **Before:** `fingerprint.sql` and the row-count query on the old project.
   A restricted project may still accept a direct database connection even
   while its API answers 402; if it refuses, the restriction has to clear first.
3. **Extensions:** `before-restore.sql` on the new project.
4. **Dump and restore:**
   `OLD_REF=gpijpmepzowwhvgkriqu NEW_REF=<new> OLD_PASSWORD='...' NEW_PASSWORD='...' bash supabase/migrate/dump-restore.sh`
5. **Storage policies (3b), `realtime-policies.sql` (calls and notifications are refused without it), then `after-restore.sql`** with `NEW_PROJECT_REF_HERE`
   replaced by the new ref in both places, and the two vault secrets minted.
6. **Files:** `TARGET_URL=https://<new>.supabase.co node supabase/migrate/copy-storage.mjs --check`, then without `--check`.
   Most chat media is on Cloudflare R2 now and does not move; only what is
   still in Supabase Storage does.
7. **Edge functions: 27 now, not 10.** `supabase link --project-ref <new>` then
   `supabase functions deploy`. Their secrets cannot be read back from the old
   project, so they come from wherever you keep them. The names the code reads:
   `CF_ACCOUNT_ID CF_AI_TOKEN CF_IMAGE_MODEL CF_IMAGE_STEPS CF_TTS_MODEL CF_TURN_API_TOKEN CF_TURN_KEY_ID CF_TURN_TOKEN_ID CF_VISION_MODEL FCM_SERVICE_ACCOUNT_B64 FIREBASE_PROJECT_ID LIVEKIT_API_KEY LIVEKIT_API_SECRET LIVEKIT_URL MEDIA_PURGE_KEY MEDIA_SWEEPER_SECRET MEDIA_URL NVIDIA_API_KEY NVIDIA_BASE_URL NVIDIA_MODEL OPENAI_API_KEY OPENAI_BASE_URL OPENAI_IMAGE_GENERATION OPENAI_IMAGE_MODEL OPENAI_MODEL OPENAI_NUDGE_MODEL OPENAI_POLISH_MODEL OPENAI_REALTIME_MAX_SECONDS OPENAI_REALTIME_MODEL OPENAI_REALTIME_VAD OPENAI_TRANSCRIBE_MODEL OPENAI_VOICE_REASONING_EFFORT OPENAI_WEB_SEARCH PUSH_TRIGGER_SECRET SAAVN_URL SARVAM_API_KEY SARVAM_STT_MODEL SARVAM_TTS_MODEL SARVAM_TTS_SPEAKER SARVAM_TTS_TEMPERATURE SEND_SMS_HOOK_SECRET SPICY_API_KEY SPICY_BASE_URL SPICY_MODEL TMDB_API_KEY TMDB_TOKEN TURN_PROVIDER TURN_STATIC_AUTH_SECRET TURN_URLS TV_PROXY_URL TWILIO_ACCOUNT_SID TWILIO_AUTH_TOKEN TWILIO_FROM TWILIO_MESSAGING_SERVICE_SID TWOFACTOR_API_KEY`
   (not every one is required; a missing one turns its feature off).
8. **Point the code at it:** `NEW_REF=<new> NEW_ANON_KEY=<publishable key> node supabase/migrate/repoint.mjs`,
   read what it would change, then again with `--write`. It covers the native
   MovieBox proxies, the Workers, package.json and `.mcp.json`. Then
   `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` in `apps/web/.env` **and** in
   Cloudflare Pages build settings, redeploy the Workers, a new APK (the native
   proxy carries the URL), and an OTA.
9. **Auth:** Google provider, redirect URLs, site URL, SMS hook, in the new
   project dashboard. Everybody is signed out once (new JWT secret); accounts,
   chats and device keys come across.
10. **After:** `fingerprint.sql` on the new project, compared with step 2.

---

Everything here was checked against the live project on 2026-09-07, not written
from memory. Where a number appears — 55 tables, 113 policies, 149 stored files —
it was counted.

---

## Read this first: do not rebuild from `supabase/migrations`

The obvious plan is to point the new project at this repo and replay the
migrations. That produces a database that does not match the one it is
replacing, and it does it quietly. Checked directly:

| | |
|---|---|
| Migrations applied to the live database | **122** |
| Migration files in `supabase/migrations` | **120** (115 before this was written) |
| Applied with no file at all | **5** — now recovered, see below |
| Files never applied | **3** |
| Same migration, different version number | throughout |

The five that existed only in the database were pulled back out of
`supabase_migrations.schema_migrations`, where Supabase keeps the SQL it ran, and
written to disk:

- `20260932000001_device_key_seen_column_privilege` — withholds `key_seen_at`
  from other accounts. Missing it silently widens a read.
- `20260932000002_device_key_sweep_enforces_limit`
- `20260937000001_backup_anchor_revoke_default_writes`
- `20260944000001_update_notice_revoke_anon_write`
- `20260945000001_clear_copied_ai_display_names` — a one-off data repair, kept
  for the record; it matches nothing on a fresh database.

Two more differ only in shape: `missions_referrals_badges` is one file here and
ran as three parts, and `premium_and_hd` is one file here and ran as
`premium_flag` + `premium_not_self_grantable`. Same content, different rows.

`20260949000000_account_key.sql` was the one file here that had never run. It
was applied to the live project on 2026-09-08, so the dump carries it and the
new project starts with it.

The repo is now honest about what ran. It is still not the thing to rebuild
from — **dump the live database instead.** The dump is the truth; the migration
history is how it got there.

---

## What moves, and how

| | How it moves |
|---|---|
| 55 tables, 371 columns, 202 constraints, 99 indexes | `pg_dump` |
| 113 RLS policies, 55 tables with RLS on | `pg_dump` |
| 118 functions, 19 triggers, 3 views | `pg_dump` |
| Column-level grants (4,172) | `pg_dump` |
| 43 auth users and their identities | `pg_dump --data-only` of two `auth` tables |
| All row data | `pg_dump` |
| 6 extensions | **`before-restore.sql`** |
| 8 cron jobs | **`after-restore.sql`** |
| 2 vault secrets | **`after-restore.sql`** — values are yours |
| Realtime publication (6 tables) | **`after-restore.sql`** |
| Old project URL inside 3 functions | **`after-restore.sql`** |
| Old project URL inside 28 rows | **`after-restore.sql`** |
| 26 storage.objects policies | **neither — see below** |
| 8 storage bucket definitions | `pg_dump --data-only` of `storage.buckets` |
| 151 stored files, 89 MB | **`copy-storage.mjs`** |
| 10 edge functions | **yours** — `supabase functions deploy` |
| 24 edge-function secrets | **yours** — they are credentials |
| App config, auth providers, redirect URLs | **yours** — dashboard and `.env` |

---

## The order

### 1. Record what you are leaving

Run `fingerprint.sql` on the **old** project and keep the output. It is 14 rows.
Here is what it returned on 2026-09-07, so a difference is visible even if you
skip this step:

| category | items | digest |
|---|---|---|
| table+column acls | 55 | `c2f8acfbbe83cecd503ae2e073e00f9e` |
| columns | 372 | `72b2889d21b636f919b24c281e655aa3` |
| constraints | 202 | `fe2265647090c5d9826643b66709fe72` |
| cron jobs | 8 | `60310a0cf885697bd8e2e3488a254fb3` |
| extensions | 7 | `cca1b1c5ce9b500e654938c8884671af` |
| functions | 120 | `509ceee562f6cda61264d8d6b743feff` |
| function acls | 120 | `c9f6059eb2296e87fa2eaeb360b00b1c` |
| indexes | 99 | `f38225913630437af2df97aac6e38da7` |
| policies | 113 | `5678c569900abacbf26eaff1beaf0ca1` |
| realtime tables | 6 | `e00bab20b9cc914065ebb59b24f18c5c` |
| rls enabled | 55 | `8ec075d20929da10b6a7b2ad203776d0` |
| storage buckets | 8 | `c3dce9ac74a88047bcbfcf9ac7a0f818` |
| storage policies | 26 | `e5cd70e2cc6aea21c0e311582b134a38` |
| triggers | 19 | `775a4da127b359ba159eaf066afbed65` |
| views | 3 | `8e22b7ef87893dff6c32e4fcae8d9363` |

Retaken on 2026-09-08, after `account_key` was applied. That migration moved
exactly three of the fourteen and nothing else: one column (`unlock_secret`),
two functions (`upsert_account_key`, `claim_account_key`), and the ten column
grants that come with a new column. The other eleven digests are unchanged from
the day before, which is the check working - a schema fingerprint that does not
move when only data moves, and moves precisely as far as the DDL did.

These will move again if anything else changes in the old project between now
and the move, which is the point of re-running it rather than trusting the
table.

### 1a. The category that was missing, and what it hid

`fingerprint.sql` gained a fifteenth category after the move, because fourteen
were not enough. `pg_get_functiondef` does not include grants, so every function
compared byte-identical on both projects while sixteen of them were callable by
`anon` on the new one — among them `upsert_account_key`, which writes the key
that opens an account's message history, and `set_premium`, which has a whole
migration named after not being self-grantable.

Same cause as the table ACLs, in the half that was not undone: the schema reset
ran `alter default privileges ... grant all` for both tables **and** functions,
and the repair afterwards revoked only the tables. A dump only ever GRANTs.

The lesson generalises past this migration: **a category that compares
definitions is not comparing permissions.** If a check passes on everything and
you have not compared who may call it, you have not checked the half that
matters.

Comparing function ACLs also found something older than the move. Two nightly
sweeps end with `revoke all on function ... from anon, authenticated`, which
does nothing at all: a function's default ACL grants EXECUTE to PUBLIC, and both
roles inherit from PUBLIC. Two `security definer` functions that delete rows,
callable over REST by anybody, on both projects, since the day they were
written. Fixed on both — see
`20260952000000_sweeps_are_not_callable_by_clients.sql`.

### 1b. The line the dump has to match

Maintenance went on at **2026-09-07 16:38 UTC**. These are the counts at that
moment - as a reference point, **not** as the number to match. See below.

Turning maintenance on does not stop everybody at once. Four more messages and
one more file arrived after it went live, the last at 17:28, fifty minutes
later: the service worker keeps serving the cached bundle to anyone who already
had the app open, and an installed APK does not fetch `index.html` from
Cloudflare at all. New arrivals see the maintenance page; sessions already
running do not. It went quiet on its own after that - nothing has been written
in the seventeen hours since.

| | |
|---|---|
| accounts | 43 |
| messages | 47,329 |
| conversations | 81 |
| device keys | 74 |
| storage objects | 151 |

So the number to match is not the one above. **Run this on the old project
immediately before the dump, and again immediately after**, and use that pair:

```sql
select (select count(*) from auth.users)            as accounts,
       (select count(*) from public.messages)       as messages,
       (select count(*) from public.conversations)  as conversations,
       (select count(*) from public.device_keys)    as device_keys,
       (select count(*) from storage.objects)       as files,
       (select max(created_at) from public.messages) as newest_message;
```

`newest_message` is the one to read first. If it is hours old, every client has
genuinely stopped and the dump is a clean line. If it is minutes old, somebody
is still writing - wait, and take the dump when it stops moving.

If the before and after counts differ, the dump was taken across a moving
target: retake it. Then the same query on the **new** project must equal the
*after* numbers. Lower on the new one means the restore dropped rows, which
`psql` reports and does not stop for.

These are row counts and move with use; the digests in step 1 are schema and do
not. Both have to match, and they fail differently: a wrong count is missing
data, a wrong digest is a missing rule. A restore can pass one and fail the
other.

### 2. Prepare the new project

Create it, then run **`before-restore.sql`** in its SQL editor. It installs the
six extensions and tells you if a version is older than the source.

### 3. Dump and restore

`pg_dump` and `psql` are not installed on this machine and the Supabase CLI's
own `db dump` needs Docker, which is not installed either. The PostgreSQL 17.6
client binaries are unpacked at `.tools/pgsql` instead — same version as both
servers, no install, and `.tools/` is already gitignored.

**`dump-restore.sh` is the whole of this step:**

```bash
OLD_PASSWORD='...' NEW_PASSWORD='...' bash supabase/migrate/dump-restore.sh
```

It finds a working route to each project, counts the rows on the old one, takes
the three dumps, refuses to continue if `public.sql` came back too small to
contain data, counts again to prove nothing moved while it was reading,
restores, and prints both sides to compare. Passwords go in `PGPASSWORD` rather
than a connection URI, so one containing `@` or `/` needs no percent-encoding.

The rest of this section is what it does, for when it has to be done by hand.

### The password, and which host to use

**The database password is not viewable after creation.** If it was not written
down, reset it — *Settings → Database → Reset database password*. The warning
there says resetting breaks existing connections, and for this project it breaks
nothing: PINGO never opens a direct Postgres connection. The app talks to
PostgREST with the publishable key, the ten edge functions use the service role
key, and `pg_cron` and `pg_net` run inside the database. Checked — nothing in the
repository holds a `postgres://` connection string except this runbook and one
test script.

Now the host, and this is the part that stops people:

| | Use it? |
|---|---|
| `db.<ref>.supabase.co:5432` — direct | Best, **but free projects are IPv6-only here.** On an IPv4-only network it will not resolve. |
| `aws-1-<region>.pooler.supabase.com:5432` — **session** pooler | **Works for dump and restore.** Note the username is `postgres.<ref>`, not `postgres`. |
| `...pooler.supabase.com:6543` — **transaction** pooler | **No.** It cannot hold the session state a dump or restore needs. |

An earlier version of this page said "use the direct connection, not the
pooler", which is wrong in both directions: direct may be unreachable, and the
session pooler is fine. Only port 6543 is disqualified.

This project's session pooler host is already recorded in
`supabase/.temp/pooler-url`:

```
postgresql://postgres.lppzoqgvshhmxqsvggug@aws-1-ap-south-1.pooler.supabase.com:5432/postgres
```

Try direct first; if it does not resolve, use the session pooler.

Three dumps, not one. `public` is yours and moves whole; `auth` and `storage` are
Supabase's own and already exist in the new project, so only their *rows* move.

```bash
# Direct - try these first
OLD="postgresql://postgres:PASSWORD@db.lppzoqgvshhmxqsvggug.supabase.co:5432/postgres"
NEW="postgresql://postgres:PASSWORD@db.gpijpmepzowwhvgkriqu.supabase.co:5432/postgres"

# Session pooler - the fallback when direct will not resolve. Different
# username, same port. The new project's region is ap-south-1 as well.
# OLD="postgresql://postgres.lppzoqgvshhmxqsvggug:PASSWORD@aws-1-ap-south-1.pooler.supabase.com:5432/postgres"
# NEW="postgresql://postgres.gpijpmepzowwhvgkriqu:PASSWORD@aws-1-ap-south-1.pooler.supabase.com:5432/postgres"

# 1. The application schema, structure and data together.
#    --no-owner because the roles differ. Privileges are deliberately NOT
#    skipped: there are 4,172 column grants, and one of them is the only thing
#    keeping `key_seen_at` out of other accounts' reach.
pg_dump "$OLD" --schema=public --no-owner --file=public.sql

# 2. The accounts, data only - those tables already exist and are managed.
#    `users` and `identities` and nothing else: sessions and refresh tokens are
#    signed with the old project's JWT secret and are void in the new one, and
#    `flow_state` and `one_time_tokens` are mid-flight junk.
pg_dump "$OLD" --data-only --no-owner \
  --table=auth.users --table=auth.identities --file=auth.sql

# 3. Bucket configuration only. The files themselves are step 5.
pg_dump "$OLD" --data-only --no-owner --table=storage.buckets --file=buckets.sql

psql "$NEW" --file=public.sql
psql "$NEW" --file=auth.sql
psql "$NEW" --file=buckets.sql
```

**Everybody will be signed out.** The new project signs its tokens with a
different secret, so every existing session is void whatever you copy. That is
unavoidable, and it is survivable: user ids come across unchanged, so every row
that points at an account still points at the right one, and signing out has
never cleared this app's local database or its device keys - people sign back in
and their chats are still there.

Expect errors on objects Supabase already created: roles, extensions, some `auth`
and `storage` objects. Those are normal. Read them anyway - an error on a
**`public`** object is not.

### 3b. Two things a `--schema=public` dump cannot bring

Both were found by the fingerprint after the restore "succeeded", and both would
have been invisible until somebody used the app.

**The 26 policies on `storage.objects`.** They live in the `storage` schema, so
they were never in the dump. Bucket rows are configuration, not permission:
without these, the six private buckets are unreadable to the people who own the
files in them, and the chat-media buckets have no membership check at all.
Generate them from the old project and apply them to the new one:

```sql
select string_agg(
  format('create policy %I on storage.%I as %s for %s to %s%s%s;',
    policyname, tablename, lower(permissive), lower(cmd), array_to_string(roles, ', '),
    case when qual is not null then ' using (' || qual || ')' else '' end,
    case when with_check is not null then ' with check (' || with_check || ')' else '' end),
  E'
' order by tablename, policyname)
from pg_policies where schemaname = 'storage';
```

They reference `can_read_chat_media` and `profiles` unqualified, so run the
result with `set local search_path to public, storage;` first.

**Eight tables that are deliberately narrower than the rest.** This one is a
trap of the target's own making. If the new project's schema was reset with
`alter default privileges in schema public grant all on tables to anon,
authenticated` — which is what a fresh Supabase project looks like — then every
table the dump creates inherits full privileges *before* the dump's grants
apply. And a dump only ever GRANTs; it never revokes. So `recovery_packages`,
`device_keys`, `profiles`, `conversation_members`, `backup_anchor`,
`recovery_requests`, `update_notice` and `user_badges` all come out wide open,
with `recovery_packages` handing every signed-in user the key material for every
account.

Do not set those default privileges before restoring. If it has already
happened, the `table+column acls` digest catches it — and note that a
table-level `REVOKE` also drops the column-level grants, so each fix is a revoke
*and* a re-grant, the way the original migrations wrote them.

### 4. Everything the dump did not carry

Open **`after-restore.sql`**, fill in the two shared secrets in section 3 (the
new project ref is already filled in), and run it on the new project.

On the two secrets: they do **not** have to match the old project's. Each is a
shared secret between the database and one edge function, so the only
requirement is that both sides agree - and the old values cannot be read
anyway, by anyone, which is the point of the vault. The simplest thing is to let
the database mint them and never type them at all:

```sql
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'),
                           'push_trigger_secret', 'presented to push-send');
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'),
                           'media_sweeper_secret', 'presented to purge-media');
```

Then read them once, in the SQL editor, to set the matching environment variable
on each function:

```sql
select name, decrypted_secret from vault.decrypted_secrets
 where name in ('push_trigger_secret', 'media_sweeper_secret');
```
It rewrites the three functions and the 28 rows that still point at the old
project, recreates the 8 cron jobs, sets the vault secrets, and asserts the
realtime publication.

The two rewrites matter most, because neither failure announces itself.

Without the **function** rewrite the new database keeps calling the *old*
project's edge functions. Everything returns 200. Push works, sweeps run, and all
of it belongs to a project nobody is using.

Without the **row** rewrite, 28 stored image URLs still name the old project:
19 profile avatars, 5 banners, a group's avatar, cover and wallpaper, and one AI
banner. These are full `https://<ref>.supabase.co/storage/...` URLs rather than
paths. While the old project is still up they keep working, which is the worse
outcome — the new app quietly serves pictures out of the old project until the
day you delete it, and then 28 people lose their avatar at once.

Check both afterwards:

```sql
-- functions: expect 0 rows
select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.prosrc like '%lppzoqgvshhmxqsvggug%';

-- rows: expect 0
select count(*) from public.profiles where avatar_url like '%lppzoqgvshhmxqsvggug%';
```

### 5. Move the files

149 objects, 89 MB, across 8 buckets — `avatars` and `onboarding` are public, the
other six are not. Step 3 brought the bucket *configuration*; the bytes, and the
`storage.objects` rows that index them, did not come with it.

Copy them through the Storage API rather than dumping `storage.objects`: an
uploaded file writes its own row, so the index stays consistent with what is
actually there. A dumped row with no file behind it is a broken image that looks
like a bug in the app.

Keep the paths identical. The storage policies are path-based - they match on the
owner's id being the first segment - so a file that lands at a different path is
a file its owner can no longer read.

**Done, and checked.** 152 objects, 94,848,439 bytes, across all eight buckets.
Both projects return the same digest over every `bucket/path:size`:

```
1542690e74899749b8f7731117cab3ee
```

That is the check worth running rather than comparing counts: the storage
policies match on the path, so two projects can hold the same number of files
and still be wrong.

```sql
select count(*), sum((metadata->>'size')::bigint),
       md5(string_agg(bucket_id||'/'||name||':'||(metadata->>'size'), E'
'
                      order by bucket_id, name))
from storage.objects;
```

`copy-storage.mjs` does all of it:

```bash
export SOURCE_URL="https://lppzoqgvshhmxqsvggug.supabase.co"
export SOURCE_SERVICE_KEY="..."
export TARGET_URL="https://NEWREF.supabase.co"
export TARGET_SERVICE_KEY="..."

node supabase/migrate/copy-storage.mjs --check   # compare, write nothing
node supabase/migrate/copy-storage.mjs           # do it
```

Service role on both sides, because six of the eight buckets are private and
uploading into somebody else's folder is what the policies exist to stop. The
keys are read from the environment and are not written anywhere.

Run `--check` first. It reports what it would copy and refuses if the two URLs
are the same project, and it flags a bucket whose public flag differs between
the two — getting that backwards on `photos` publishes every chat photo in the
app, so it is checked rather than assumed.

The copy is resumable: an object already on the target at the same size is
skipped, so a run that dies at file 90 is finished by running it again.

### 6. Deploy the edge functions

```bash
supabase functions deploy --project-ref NEWREF
```

Ten of them: `ai-chat`, `livekit-token`, `purge-media`, `push-send`, `stt`,
`stt-stream`, `tts`, `turn-credentials`, `username-login`, `vision`.

Then set their secrets. `SUPABASE_URL`, `SUPABASE_ANON_KEY` and
`SUPABASE_SERVICE_ROLE_KEY` are injected by Supabase — do not set those. These
are the 24 that are yours:

| function | secrets |
|---|---|
| `ai-chat` | `CF_ACCOUNT_ID` `CF_AI_TOKEN` `CF_IMAGE_MODEL` `CF_IMAGE_STEPS` `NVIDIA_API_KEY` `NVIDIA_BASE_URL` `NVIDIA_MODEL` |
| `livekit-token` | `LIVEKIT_API_KEY` `LIVEKIT_API_SECRET` `LIVEKIT_URL` |
| `purge-media` | `MEDIA_SWEEPER_SECRET` |
| `push-send` | `FCM_SERVICE_ACCOUNT_B64` `PUSH_TRIGGER_SECRET` |
| `stt` | `SARVAM_API_KEY` `SARVAM_STT_MODEL` |
| `stt-stream` | `SARVAM_API_KEY` |
| `tts` | `CF_ACCOUNT_ID` `CF_AI_TOKEN` `CF_TTS_MODEL` `SARVAM_API_KEY` `SARVAM_TTS_MODEL` `SARVAM_TTS_SPEAKER` `SARVAM_TTS_TEMPERATURE` |
| `turn-credentials` | `CF_TURN_API_TOKEN` `CF_TURN_KEY_ID` `CF_TURN_TOKEN_ID` `TURN_PROVIDER` `TURN_STATIC_AUTH_SECRET` `TURN_URLS` |
| `vision` | `CF_ACCOUNT_ID` `CF_AI_TOKEN` `CF_VISION_MODEL` |

`PUSH_TRIGGER_SECRET` and `MEDIA_SWEEPER_SECRET` must match what you put in the
vault in step 4. They are the same secret on two sides of one call — if they
disagree, push registers fine and never arrives.

### 7. Point the app at it

- `apps/web/.env` — `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`
- The same two in the **Cloudflare Pages** project's build environment. The build
  that runs on Cloudflare does not read the local `.env`; setting only one of the
  two places is the version of this that looks done and is not.
- The Android app embeds the same values at build time, so it needs a fresh APK.
  Not built as part of this.
- Dashboard: auth providers, redirect URLs, and site URL.

### 8. Check it

Run `fingerprint.sql` on the new project and compare all 14 rows against step 1.
A differing **count** means something is missing. A matching count with a
differing **digest** is the more interesting failure — same number of policies,
one of them weaker. The bottom of `fingerprint.sql` has the queries that print
the underlying rows for each category so the difference can be found.

One thing is normalised so it does not raise a false alarm: three function
bodies contain the project's own REST URL and are *supposed* to differ after the
move, so the ref is replaced with a placeholder before hashing. A function still
pointing at the old project is caught by `after-restore.sql`, which is the script
whose job that is.

Read the counts as well as the digests. Two digests matching over zero rows is a
pass that proves nothing.

---

## The delta, after the cutover

A dump is a line drawn at a moment, and the cutover came hours later. In
between, devices still running the cached bundle kept writing to the old
project. Five rows landed there and nowhere else:

| | |
|---|---|
| messages | 2 |
| notifications | 2 (theirs) |
| journey_public | 1 row updated |

Found by scanning **every** table on the old project for rows newer than the
dump rather than by guessing which ones could have moved, and by comparing row
counts for the twelve tables that carry no timestamp at all. Carried across with
triggers disabled: the notifications already existed and were copied verbatim,
so letting the insert trigger rebuild them would have duplicated them — and
`on_notification_push` would have sent a push for a message eight hours old that
had already been delivered. `conversations.last_message_at`, the one thing a
trigger would have done that was still wanted, is set explicitly.

Verified by digest rather than by eye, because a mistyped `envelope` is a
message nobody can ever open:

```sql
-- run on both; the two strings must match
select count(*), md5(string_agg(id::text, ',' order by id))
  from public.messages where created_at <= '<the cutover moment>';
```

All 47,338 message ids present on the old project are present on the new one:
`55c44abd2df697dbf0ce04476d82ea2a` on both. The copied rows hash identically
too, envelope included.

Everything the new project has *more* of is correct and stays: one message
written after cutover, two `push_deliveries` from its own retries, one
`device_key` from a fresh sign-in, and two `recovery_packages` — which are the
`account_key` migration doing its job, minting a per-account key as people sign
in.

## Still yours to do

These are blocked on you, not on the work:

1. **Database passwords.** Steps 3 and 5 need them; they are not something to
   hand over. The scripts here are built so nothing else does.
2. **The 24 edge-function secrets.** Same reason.
3. **An APK**, if the Android app should point at the new project.
