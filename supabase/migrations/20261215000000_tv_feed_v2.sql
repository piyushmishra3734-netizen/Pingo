-- PINGO TV For you, v2.
--
--   * Tags, like Netflix's micro-genres: tv_titles gets TMDB keywords, the
--     viewer's taste becomes a profile over keywords + genres + language, every
--     title is scored by how well it matches, and the strongest tags become
--     their own rows ("Supernatural Anime", "Based on Manga").
--   * Titles that do not play are left out; titles known to play get a lift.
--   * A small daily shuffle keeps the page from looking the same every day.
--   * New viewers start from their own languages and country.
--
-- Adds two columns to tv_titles, replaces tv_note's body and tv_feed()
-- with tv_feed(p_langs, p_country).

alter table public.tv_titles
  add column if not exists tags text[],
  add column if not exists tagged_at timestamptz;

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
        -- A keywords-only entry ({k, kw}) leaves the title itself alone.
        if e ? 't' then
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
        end if;
        -- TMDB keywords: the small, exact tags ("curse", "based on manga", "time loop").
        -- An empty list still counts, so a title without keywords is not asked for again.
        if jsonb_typeof(e -> 'kw') = 'array' then
          update public.tv_titles
          set tags = array(
                select distinct lower(btrim(x))
                from jsonb_array_elements_text(e -> 'kw') x
                where length(btrim(x)) between 2 and 40
                  and lower(btrim(x)) not in ('duringcreditsstinger', 'aftercreditsstinger', 'woman director',
                                              'based on novel or book', 'live action remake', 'remake', 'sequel', '3d')
                limit 25),
              tagged_at = now()
          where key = e ->> 'k' and (tagged_at is null or tagged_at < now() - interval '30 days');
        end if;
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

revoke all on function public.tv_note(jsonb, jsonb) from public, anon;
grant execute on function public.tv_note(jsonb, jsonb) to authenticated;

drop function if exists public.tv_feed();

create or replace function public.tv_feed(p_langs text[] default null, p_country text default null)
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
  langs text[];
  n_all int;
  tg_max real;
  tag_row record;
  used text[] := '{}';
  tag_rows int := 0;
  overlap int;
  kind text;
  -- Tags good enough to name a row after. Everything else still counts for the
  -- score, but "tragedy" or "battle" make poor shelves.
  row_tags constant text[] := array[
    'supernatural', 'curse', 'demon', 'exorcism', 'ghost', 'paranormal', 'haunted house', 'possession', 'spirit',
    'based on manga', 'shounen', 'seinen', 'isekai', 'mecha', 'samurai', 'ninja', 'superhuman abilities', 'magic',
    'dark fantasy', 'sword and sorcery', 'mythology', 'hindu mythology', 'superhero', 'based on comic',
    'serial killer', 'psychological thriller', 'murder', 'investigation', 'detective', 'police', 'heist', 'gangster',
    'mafia', 'drug cartel', 'spy', 'revenge', 'corruption', 'politics', 'time travel', 'time loop', 'dystopia',
    'post-apocalyptic future', 'artificial intelligence (a.i.)', 'alien', 'space', 'monster', 'kaiju', 'dinosaur',
    'zombie', 'vampire', 'slasher', 'survival', 'martial arts', 'sports', 'cricket', 'high school', 'coming of age',
    'love triangle', 'romcom', 'romantic comedy', 'small town', 'village', 'based on true story', 'biography',
    'war', 'world war ii', 'military', 'comedy horror', 'supernatural horror', 'found footage'];
  indian boolean := upper(coalesce(p_country, '')) = 'IN';
begin
  -- At most 4 two- or three-letter codes; anything else is ignored.
  langs := array(select distinct lower(x) from unnest(coalesce(p_langs, '{}')) x where x ~* '^[a-z]{2,3}$' limit 4);
  if uid is null then return null; end if;

  select count(*) into n_liked from public.tv_taste where user_id = uid and score >= 0.75 and not hidden;
  -- How much the page is this viewer's own: half after one clear like, 75% after three.
  s := n_liked::real / (n_liked + 1);
  select coalesce(avg(vote_avg) filter (where vote_count > 50), 6.5) into c_avg from public.tv_titles;

  create temp table if not exists tv_feed_scored (
    key text primary key, nb real, prior real, friends int, final real, genre int, lang text, play real, tg real default 0
  ) on commit drop;
  truncate tv_feed_scored;

  /*
   * Taste in tags, like Netflix's micro-genres. Every title is a bag of
   * features: its TMDB keywords ("curse", "sorcerer", "based on manga"),
   * its genres (g:16) and its language (l:ja). The viewer's profile adds up
   * the features of what they liked (recent counts more, 45-day half-life)
   * and takes away those of what they hid, each weighted by how rare the
   * feature is: "anime" says little, "cursed objects" says a lot.
   */
  create temp table if not exists tv_feed_prof (tag text primary key, u real, df int) on commit drop;
  truncate tv_feed_prof;
  select count(*) into n_all from public.tv_titles;
  insert into tv_feed_prof (tag, u, df)
  with feats as (
    select ti.key, f.tag
    from public.tv_titles ti
    cross join lateral (
      select unnest(coalesce(ti.tags, '{}')) as tag
      union select 'g:' || unnest(ti.genres)
      union select 'l:' || ti.lang where ti.lang is not null
    ) f
  ),
  df as (select tag, count(*) as df from feats group by tag),
  me as (
    select t.key,
           (case when t.hidden or t.score < 0 then -0.6 else ln(1 + t.score) end)
             * power(0.5, extract(epoch from now() - t.last_at) / 86400.0 / 45.0) as w
    from public.tv_taste t
    where t.user_id = uid and (t.score >= 0.75 or t.hidden or t.score <= -0.5)
    order by t.last_at desc
    limit 80
  )
  select f.tag, sum(me.w) * ln((n_all + 1.0) / (df.df + 1.0)), df.df
  from me
  join feats f on f.key = me.key
  join df on df.tag = f.tag
  where df.df >= 2
  group by f.tag, df.df
  having sum(me.w) <> 0;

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
  votes as (
    select case when v.media_type = 'tv' then 't' else 'm' end || v.tmdb_id as key,
           count(*) filter (where v.worked) as worked,
           count(*) filter (where not v.worked) as failed
    from public.tv_source_votes v
    where v.voted_at > now() - interval '90 days'
    group by 1
  ),
  played as (
    select t.key, count(*) as n from public.tv_taste t where t.seconds >= 120 group by t.key
  ),
  maxnb as (select greatest(max(score), 0.0001) as m from nb)
  insert into tv_feed_scored (key, nb, prior, friends, final, genre, lang, play)
  select ti.key,
         coalesce(nb.score, 0) / maxnb.m,
         0.7 * ((ti.vote_count / (ti.vote_count + 200.0)) * ti.vote_avg + (200.0 / (ti.vote_count + 200.0)) * c_avg) / 10.0
           + 0.3 * least(1, ln(1 + ti.popularity) / ln(1000.0)),
         coalesce(fr.cnt, 0),
         0, ti.genres[1], ti.lang,
         case when coalesce(vo.worked, 0) + coalesce(pl.n, 0) > 0 then 0.08 else 0 end
  from public.tv_titles ti
  cross join maxnb
  left join nb on nb.key = ti.key
  left join fr on fr.key = ti.key
  left join mine on mine.key = ti.key
  left join votes vo on vo.key = ti.key
  left join played pl on pl.key = ti.key
  where (mine.key is null or (not mine.hidden and mine.score < 0.75))
    and not (coalesce(vo.failed, 0) >= 2 and coalesce(vo.worked, 0) = 0 and coalesce(pl.n, 0) = 0);

  -- How well each title's features match the profile (longer bags do not win by size).
  with sim as (
    select sc.key, sum(coalesce(p.u, 0)) / sqrt(count(*) + 4.0) as v
    from tv_feed_scored sc
    join public.tv_titles ti on ti.key = sc.key
    cross join lateral (
      select unnest(coalesce(ti.tags, '{}')) as tag
      union select 'g:' || unnest(ti.genres)
      union select 'l:' || ti.lang where ti.lang is not null
    ) f
    left join tv_feed_prof p on p.tag = f.tag
    group by sc.key
  )
  update tv_feed_scored sc set tg = sim.v from sim where sim.key = sc.key;
  select greatest(max(tg), 0.0001) into tg_max from tv_feed_scored;
  update tv_feed_scored set tg = tg / tg_max where true;

  update tv_feed_scored
  set final = s * (0.35 * nb + 0.45 * tg + 0.2 * prior) + (1 - s) * prior + 0.2 * ln(1 + friends) / ln(5.0)
            + play
            + 0.06 * (abs(hashtext(key || current_date::text)) % 1000) / 1000.0
            -- New viewers: their languages and country lead until their own taste takes over.
            -- English is on nearly every phone, so it says little: the other languages lead.
            + (1 - s) * (case when lang <> 'en' and lang = any (langs) then 0.18
                              when indian and lang in ('hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu') then 0.1
                              when lang = any (langs) then 0.05
                              else 0 end)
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
      -- TMDB's lists are rough (The Flintstones after Jujutsu Kaisen): keep the ones that fit the taste.
      where nn.key = seed.key and sc.tg >= 0.25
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

  /*
   * Micro-genre rows: the viewer's strongest keyword tags, each a row of the
   * best titles carrying it ("Supernatural", "Based on Manga", "Revenge").
   * At most four, and a row that would mostly repeat an earlier one is skipped.
   */
  for tag_row in
    select p.tag, p.u from tv_feed_prof p
    where p.u > 0 and p.tag = any (row_tags) and p.df >= 3
    order by p.u * ln(1 + p.df) desc
    limit 12
  loop
    select jsonb_agg(z.key order by z.final desc),
           case when count(*) filter (where z.anime) * 2 > count(*) then 'anime'
                when count(*) filter (where z.lang = 'hi') * 2 > count(*) then 'hindi'
                when count(*) filter (where z.key like 't%') * 2 > count(*) then 'series'
                else 'films' end,
           count(*) filter (where z.key = any (used))
      into row_items, kind, overlap
    from (
      select sc.key, sc.final, sc.lang, (16 = any (ti.genres) and sc.lang = 'ja') as anime
      from tv_feed_scored sc
      join public.tv_titles ti on ti.key = sc.key
      where tag_row.tag = any (ti.tags)
      order by sc.final desc
      limit 15
    ) z;
    if jsonb_array_length(coalesce(row_items, '[]')) >= 5 and overlap * 2 < jsonb_array_length(row_items) then
      out_rows := out_rows || jsonb_build_object('id', 'tag:' || tag_row.tag, 'label', initcap(tag_row.tag), 'tag', tag_row.tag,
        'kind', kind, 'why', 'Because you like ' || tag_row.tag, 'keys', row_items);
      used := used || array(select jsonb_array_elements_text(row_items));
      tag_rows := tag_rows + 1;
      exit when tag_rows >= 4;
    end if;
  end loop;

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
  -- Nothing liked yet: the first language the phone gave that is not English.
  if top_lang is null then
    select x into top_lang from unnest(langs) x where x <> 'en' limit 1;
    if top_lang is null and indian then top_lang := 'hi'; end if;
  end if;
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
    'v', 3,
    -- The taste profile itself: the phone uses it to arrange the whole home page.
    'profile', (select coalesce(jsonb_object_agg(tag, round(u::numeric, 3)), '{}'::jsonb)
                from (select tag, u from tv_feed_prof order by abs(u) desc limit 80) z),
    -- Titles still without keywords, the viewer's own first: the phone fetches them from TMDB.
    'untagged', (
      select coalesce(jsonb_agg(key), '[]'::jsonb) from (
        select key from (
          select t.key, 0 as pri, -extract(epoch from t.last_at) as ord
          from public.tv_taste t join public.tv_titles ti on ti.key = t.key
          where t.user_id = uid and ti.tagged_at is null
          union all
          select sc.key, 1, -sc.final from tv_feed_scored sc join public.tv_titles ti on ti.key = sc.key
          where ti.tagged_at is null
        ) q
        group by key order by min(pri), min(ord) limit 40
      ) z
    ),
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

revoke all on function public.tv_feed(text[], text) from public, anon;
grant execute on function public.tv_feed(text[], text) to authenticated;
