-- PINGO TV "For you": a home page built for each viewer.
--
-- Every title is a key: 'm<tmdb id>' for a film, 't<tmdb id>' for a series.
--
--   tv_titles     the slice of TMDB the app has seen (title, poster, language,
--                 genres, rating). Filled by the app as it shows rails.
--   tv_neighbors  "titles like this one", best first, per source (TMDB's
--                 similar + recommendations).
--   tv_taste      one row per viewer and title: how much they liked it.
--   tv_events     the raw events behind tv_taste, kept 90 days, for tuning.
--   tv_prefs      "Show what I'm watching" off = left out of friends' rows.
--
-- Nothing here is read by clients directly: three security-definer functions
-- (tv_log, tv_note, tv_feed) are the only way in. All tables are new and
-- empty, so the indexes below take no time and lock nothing that is in use.

-- The foreign keys to auth.users take a brief lock there: never wait long for it.
set lock_timeout = '5s';

create table if not exists public.tv_titles (
  key text primary key check (key ~ '^[mt][0-9]{1,9}$'),
  title text not null check (char_length(title) between 1 and 200),
  poster text check (poster ~ '^/[A-Za-z0-9._-]{1,80}$'),
  backdrop text check (backdrop ~ '^/[A-Za-z0-9._-]{1,80}$'),
  lang text check (lang ~ '^[a-z]{2,3}$'),
  genres int[] not null default '{}',
  vote_avg real not null default 0,
  vote_count int not null default 0,
  popularity real not null default 0,
  released date,
  updated_at timestamptz not null default now()
);

create table if not exists public.tv_neighbors (
  key text not null check (key ~ '^[mt][0-9]{1,9}$'),
  src text not null check (src in ('tmdb', 'movielens', 'embed')),
  nbrs text[] not null,
  updated_at timestamptz not null default now(),
  primary key (key, src)
);

create table if not exists public.tv_taste (
  user_id uuid not null references auth.users (id) on delete cascade,
  key text not null check (key ~ '^[mt][0-9]{1,9}$'),
  score real not null default 0,
  seconds int not null default 0,
  progress real not null default 0,
  hidden boolean not null default false,
  last_at timestamptz not null default now(),
  primary key (user_id, key)
);
create index if not exists tv_taste_recent_idx on public.tv_taste (last_at desc);

create table if not exists public.tv_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  key text not null,
  kind text not null,
  value real,
  at timestamptz not null default now()
);
create index if not exists tv_events_user_at_idx on public.tv_events (user_id, at desc);
create index if not exists tv_events_at_idx on public.tv_events (at);

create table if not exists public.tv_prefs (
  user_id uuid primary key references auth.users (id) on delete cascade,
  private boolean not null default false
);

alter table public.tv_titles enable row level security;
alter table public.tv_neighbors enable row level security;
alter table public.tv_taste enable row level security;
alter table public.tv_events enable row level security;
alter table public.tv_prefs enable row level security;
revoke all on public.tv_titles, public.tv_neighbors, public.tv_taste, public.tv_events, public.tv_prefs from anon, authenticated;

/*
 * tv_log: what the viewer did. Events are [{k, t, v?, p?}]:
 *   watch   v = seconds played since the last report (<= 600), p = how far in (0..1)
 *   finish  reached ~85% of a film or an episode
 *   history backfill from the phone's old history list
 *   list / unlist / share / trailer / details / search / abandon / hide / unhide
 * Weights follow the research report and are meant to be tuned.
 */
create or replace function public.tv_log(p_events jsonb, p_private boolean default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  e jsonb;
  k text;
  kind text;
  v real;
  p real;
  d real;
begin
  if uid is null then return; end if;

  if p_private is not null then
    insert into public.tv_prefs (user_id, private) values (uid, p_private)
    on conflict (user_id) do update set private = excluded.private;
  end if;

  if p_events is null or jsonb_typeof(p_events) <> 'array' then return; end if;

  for e in select value from jsonb_array_elements(p_events) limit 200 loop
    continue when jsonb_typeof(e) <> 'object';
    k := e ->> 'k';
    kind := e ->> 't';
    continue when k is null or k !~ '^[mt][0-9]{1,9}$';
    v := case when jsonb_typeof(e -> 'v') = 'number' then (e ->> 'v')::real else 0 end;
    p := case when jsonb_typeof(e -> 'p') = 'number' then (e ->> 'p')::real else 0 end;
    v := greatest(0, least(v, 600));
    p := greatest(0, least(p, 1));

    d := case kind
      when 'watch' then v / 1800.0      -- half an hour watched = +1
      when 'finish' then 2.5
      when 'history' then 0.8
      when 'list' then 1.5
      when 'unlist' then -1
      when 'share' then 2
      when 'trailer' then 0.7
      when 'details' then 0.3
      when 'search' then 0.5
      when 'abandon' then -0.7
      when 'hide' then -3
      when 'unhide' then 3
      else null
    end;
    continue when d is null;

    insert into public.tv_events (user_id, key, kind, value) values (uid, k, kind, nullif(v, 0));

    insert into public.tv_taste as t (user_id, key, score, seconds, progress, hidden, last_at)
    values (uid, k, d, case when kind = 'watch' then v::int else 0 end,
            case when kind = 'finish' then 1 else p end, kind = 'hide', now())
    on conflict (user_id, key) do update set
      score = greatest(-5, least(20, t.score + excluded.score)),
      seconds = t.seconds + excluded.seconds,
      progress = greatest(t.progress, excluded.progress),
      hidden = case kind when 'hide' then true when 'unhide' then false else t.hidden end,
      last_at = now();
  end loop;
end;
$$;

/*
 * tv_note: titles the app has shown, and TMDB's "similar" lists for titles
 * opened. Any signed-in person may add to the shared catalogue; values are
 * checked by the table constraints and bad rows are skipped, not fatal.
 */
create or replace function public.tv_note(p_titles jsonb default null, p_neighbors jsonb default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  e jsonb;
begin
  if uid is null then return; end if;

  if p_titles is not null and jsonb_typeof(p_titles) = 'array' then
    for e in select value from jsonb_array_elements(p_titles) limit 300 loop
      begin
        insert into public.tv_titles as t (key, title, poster, backdrop, lang, genres, vote_avg, vote_count, popularity, released, updated_at)
        values (
          e ->> 'k',
          left(e ->> 't', 200),
          nullif(e ->> 'p', ''),
          nullif(e ->> 'b', ''),
          nullif(e ->> 'l', ''),
          coalesce((array(select x::int from jsonb_array_elements_text(case when jsonb_typeof(e -> 'g') = 'array' then e -> 'g' else '[]'::jsonb end) x))[1:8], '{}'),
          coalesce((e ->> 'r')::real, 0),
          coalesce((e ->> 'c')::int, 0),
          coalesce((e ->> 'pop')::real, 0),
          case when (e ->> 'd') ~ '^\d{4}-\d{2}-\d{2}$' then (e ->> 'd')::date end,
          now()
        )
        on conflict (key) do update set
          title = excluded.title, poster = excluded.poster, backdrop = coalesce(excluded.backdrop, t.backdrop),
          lang = coalesce(excluded.lang, t.lang),
          genres = case when cardinality(excluded.genres) > 0 then excluded.genres else t.genres end,
          vote_avg = excluded.vote_avg, vote_count = excluded.vote_count, popularity = excluded.popularity,
          released = coalesce(excluded.released, t.released), updated_at = now()
        where t.updated_at < now() - interval '1 day';
      exception when others then
        null; -- one bad title never spoils the rest
      end;
    end loop;
  end if;

  if p_neighbors is not null and jsonb_typeof(p_neighbors) = 'array' then
    for e in select value from jsonb_array_elements(p_neighbors) limit 20 loop
      begin
        insert into public.tv_neighbors (key, src, nbrs, updated_at)
        select e ->> 'k', 'tmdb', array_agg(n order by i), now()
        from jsonb_array_elements_text(e -> 'n') with ordinality as x (n, i)
        where n ~ '^[mt][0-9]{1,9}$' and i <= 40 and n <> e ->> 'k'
        having count(*) > 0
        on conflict (key, src) do update set nbrs = excluded.nbrs, updated_at = now();
      exception when others then
        null;
      end;
    end loop;
  end if;
end;
$$;

/*
 * tv_feed: the viewer's personal rows, ready to draw.
 *
 *   final = s·(0.7·neighbour + 0.3·prior) + (1−s)·prior + 0.2·friends
 *   s = n/(n+5), n = titles this viewer clearly liked
 *   prior = Bayesian-shrunk TMDB rating (m = 200 votes) blended with popularity
 *
 * Rows: Because you watched X (up to 2), Top picks for you (genre-capped),
 * Your friends are watching, Top in PINGO this week, More in <language>,
 * Something different (genres this viewer has not tried).
 */
create or replace function public.tv_feed()
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  n_liked int;
  s real;
  out_rows jsonb := '[]'::jsonb;
  row_items jsonb;
  seed record;
  top_lang text;
  c_avg real;
begin
  if uid is null then return null; end if;

  select count(*) into n_liked from public.tv_taste where user_id = uid and score >= 0.75 and not hidden;
  s := n_liked::real / (n_liked + 5);
  select coalesce(avg(vote_avg) filter (where vote_count > 50), 6.5) into c_avg from public.tv_titles;

  create temp table if not exists tv_feed_scored (
    key text primary key, nb real, prior real, friends int, final real, genre int, lang text
  ) on commit drop;
  truncate tv_feed_scored;

  with mine as (
    select key, score, hidden, last_at from public.tv_taste where user_id = uid
  ),
  seeds as (
    select key, ln(1 + score) * power(0.5, extract(epoch from now() - last_at) / 86400.0 / 45.0) as w
    from mine where score >= 0.75 and not hidden
    order by last_at desc limit 50
  ),
  nb as (
    select x.nbr as key, sum(sd.w * (1 - (x.ord - 1) / 40.0)) as score
    from seeds sd
    join public.tv_neighbors nn on nn.key = sd.key
    cross join lateral unnest(nn.nbrs) with ordinality as x (nbr, ord)
    where x.ord <= 30
    group by x.nbr
  ),
  friend_ids as (
    select case when f.follower_id = uid then f.followee_id else f.follower_id end as fid
    from public.follows f
    where f.status = 'accepted' and (f.follower_id = uid or f.followee_id = uid)
  ),
  fr as (
    select t.key, count(distinct t.user_id)::int as cnt
    from public.tv_taste t
    join friend_ids fi on fi.fid = t.user_id
    left join public.tv_prefs pr on pr.user_id = t.user_id
    where t.score >= 0.75 and not t.hidden and coalesce(pr.private, false) = false
      and t.last_at > now() - interval '60 days'
    group by t.key
  ),
  maxnb as (select greatest(max(score), 0.0001) as m from nb)
  insert into tv_feed_scored (key, nb, prior, friends, final, genre, lang)
  select ti.key,
         coalesce(nb.score, 0) / maxnb.m,
         0.7 * ((ti.vote_count / (ti.vote_count + 200.0)) * ti.vote_avg + (200.0 / (ti.vote_count + 200.0)) * c_avg) / 10.0
           + 0.3 * least(1, ln(1 + ti.popularity) / ln(1000.0)),
         coalesce(fr.cnt, 0),
         0, ti.genres[1], ti.lang
  from public.tv_titles ti
  cross join maxnb
  left join nb on nb.key = ti.key
  left join fr on fr.key = ti.key
  left join mine on mine.key = ti.key
  where mine.key is null or (not mine.hidden and mine.score < 0.75);

  update tv_feed_scored
  set final = s * (0.7 * nb + 0.3 * prior) + (1 - s) * prior + 0.2 * ln(1 + friends) / ln(5.0)
  where true; -- PostgREST runs with safeupdate: an UPDATE needs a WHERE

  -- Because you watched X: the two most recent clear likes that have neighbours.
  for seed in
    select t.key, ti.title
    from public.tv_taste t
    join public.tv_titles ti on ti.key = t.key
    where t.user_id = uid and t.score >= 0.75 and not t.hidden
      and exists (select 1 from public.tv_neighbors nn where nn.key = t.key)
    order by t.last_at desc
    limit 2
  loop
    select jsonb_agg(x.key order by x.ord) into row_items
    from (
      select distinct on (u.nbr) u.nbr as key, u.ord
      from public.tv_neighbors nn
      cross join lateral unnest(nn.nbrs) with ordinality as u (nbr, ord)
      join tv_feed_scored sc on sc.key = u.nbr
      where nn.key = seed.key
      order by u.nbr, u.ord
    ) x
    where x.ord <= 40;
    if jsonb_array_length(coalesce(row_items, '[]')) >= 4 then
      out_rows := out_rows || jsonb_build_object('id', 'because:' || seed.key, 'label', 'Because you watched ' || seed.title,
                                         'why', 'Similar to ' || seed.title, 'keys', (select jsonb_agg(v) from (select v from jsonb_array_elements(row_items) v limit 15) z));
    end if;
  end loop;

  -- Top picks: best overall, at most 4 per main genre.
  select jsonb_agg(key order by final desc) into row_items
  from (
    select key, final from (
      select key, final, row_number() over (partition by coalesce(genre, 0) order by final desc) as rn
      from tv_feed_scored
    ) q
    where rn <= 4
    order by final desc
    limit 20
  ) z;
  if row_items is not null then
    out_rows := jsonb_build_object('id', 'foryou', 'label', case when n_liked > 0 then 'Top picks for you' else 'Popular on PINGO TV' end,
                               'why', case when n_liked > 0 then 'From what you watch' else 'Well rated and popular' end, 'keys', row_items) || out_rows;
  end if;

  -- Your friends are watching.
  select jsonb_agg(key order by friends desc, final desc) into row_items
  from (select key, friends, final from tv_feed_scored where friends > 0 order by friends desc, final desc limit 15) z;
  if jsonb_array_length(coalesce(row_items, '[]')) >= 2 then
    out_rows := out_rows || jsonb_build_object('id', 'friends', 'label', 'Your friends are watching', 'why', 'Liked by friends', 'keys', row_items,
      'counts', (select jsonb_object_agg(key, friends) from tv_feed_scored where friends > 0));
  end if;

  -- Top in PINGO this week (everyone, counted once per person).
  select jsonb_agg(key order by cnt desc) into row_items
  from (
    select t.key, count(distinct t.user_id) as cnt
    from public.tv_taste t
    where t.score >= 0.75 and not t.hidden and t.last_at > now() - interval '7 days'
      and exists (select 1 from public.tv_titles ti where ti.key = t.key)
      and not exists (select 1 from public.tv_taste h where h.user_id = uid and h.key = t.key and h.hidden)
    group by t.key
    order by cnt desc, max(t.last_at) desc
    limit 10
  ) z;
  if jsonb_array_length(coalesce(row_items, '[]')) >= 3 then
    out_rows := out_rows || jsonb_build_object('id', 'top', 'label', 'Top 10 on PINGO this week', 'why', 'Most watched by PINGO friends', 'keys', row_items, 'top10', true);
  end if;

  -- More in the viewer's main language (when it is not English).
  select ti.lang into top_lang
  from public.tv_taste t join public.tv_titles ti on ti.key = t.key
  where t.user_id = uid and t.score >= 0.75 and not t.hidden and ti.lang is not null
  group by ti.lang order by sum(t.score) desc limit 1;
  if top_lang is not null and top_lang <> 'en' then
    select jsonb_agg(key order by final desc) into row_items
    from (select key, final from tv_feed_scored where lang = top_lang order by final desc limit 15) z;
    if jsonb_array_length(coalesce(row_items, '[]')) >= 4 then
      out_rows := out_rows || jsonb_build_object('id', 'lang:' || top_lang, 'label', 'More for you in ' || top_lang, 'lang', top_lang, 'why', 'Your language', 'keys', row_items);
    end if;
  end if;

  -- Something different: genres this viewer has not liked yet, best rated first.
  if n_liked >= 3 then
    select jsonb_agg(key order by prior desc) into row_items
    from (
      select key, prior from tv_feed_scored sc
      where sc.genre is not null and sc.genre not in (
        select unnest(ti.genres) from public.tv_taste t join public.tv_titles ti on ti.key = t.key
        where t.user_id = uid and t.score >= 0.75
      )
      order by prior desc limit 12
    ) z;
    if jsonb_array_length(coalesce(row_items, '[]')) >= 4 then
      out_rows := out_rows || jsonb_build_object('id', 'different', 'label', 'Something different', 'why', 'Outside what you usually watch', 'keys', row_items);
    end if;
  end if;

  return jsonb_build_object(
    'v', 1,
    'n', n_liked,
    'rows', out_rows,
    'titles', (
      select coalesce(jsonb_object_agg(ti.key, jsonb_build_object(
        't', ti.title, 'p', ti.poster, 'b', ti.backdrop, 'r', ti.vote_avg, 'l', ti.lang,
        'g', ti.genres, 'd', ti.released)), '{}'::jsonb)
      from public.tv_titles ti
      where ti.key in (
        select jsonb_array_elements_text(r -> 'keys') from jsonb_array_elements(out_rows) r
      )
    )
  );
end;
$$;

revoke all on function public.tv_log(jsonb, boolean) from public, anon;
revoke all on function public.tv_note(jsonb, jsonb) from public, anon;
revoke all on function public.tv_feed() from public, anon;
grant execute on function public.tv_log(jsonb, boolean) to authenticated;
grant execute on function public.tv_note(jsonb, jsonb) to authenticated;
grant execute on function public.tv_feed() to authenticated;
