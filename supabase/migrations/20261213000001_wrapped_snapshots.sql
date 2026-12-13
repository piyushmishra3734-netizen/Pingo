-- Pingo Wrapped, worked out once and kept.
--
-- pingo_wrapped() counted a whole year of messages every time somebody opened
-- it (about 1.5 s of database work, and again on every replay). The year is
-- now worked out once per person and kept in wrapped_snapshots; opening
-- Wrapped reads one small row. Everybody who used PINGO this year is worked
-- out ahead of time; anybody missing is worked out on their first open.

create table if not exists public.wrapped_snapshots (
  user_id uuid not null references auth.users (id) on delete cascade,
  year integer not null,
  stats jsonb not null,
  computed_at timestamptz not null default now(),
  primary key (user_id, year)
);

alter table public.wrapped_snapshots enable row level security;
-- Nobody reads the table directly; pingo_wrapped() hands each person their own row.
revoke all on public.wrapped_snapshots from anon, authenticated;

-- The counting itself, for any one person. Server-only: clients cannot call it.
create or replace function public.pingo_wrapped_compute(p_user uuid, p_year integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  me uuid := p_user;
  y_start timestamptz := make_timestamptz(p_year, 1, 1, 0, 0, 0, 'Asia/Kolkata');
  y_end timestamptz := make_timestamptz(p_year + 1, 1, 1, 0, 0, 0, 'Asia/Kolkata');
  result jsonb;
begin
  with
  mine as (
    select m.id, m.kind, m.created_at, m.voice_duration, m.meta, m.conversation_id, c.kind as conv_kind
      from messages m
      join conversations c on c.id = m.conversation_id
     where m.sender_id = me
       and m.created_at >= y_start and m.created_at < y_end
       and m.deleted_at is null
       and m.kind <> 'system'
  ),
  people as (select * from mine where conv_kind <> 'ai'),
  days as (select distinct (created_at at time zone 'Asia/Kolkata')::date as d from people),
  streak as (
    select count(*) as len
      from (select d, d - (row_number() over (order by d))::integer as grp from days) s
     group by grp order by len desc limit 1
  ),
  busiest as (
    select (created_at at time zone 'Asia/Kolkata')::date as d, count(*) as n
      from people group by 1 order by 2 desc limit 1
  ),
  hours as (
    select extract(hour from created_at at time zone 'Asia/Kolkata')::integer as h, count(*) as n
      from people group by 1 order by 2 desc limit 1
  ),
  calls as (
    select m.meta
      from messages m
      join conversation_members cm on cm.conversation_id = m.conversation_id and cm.user_id = me
     where m.kind = 'call'
       and m.created_at >= y_start and m.created_at < y_end
       and coalesce((m.meta ->> 'durationSeconds')::numeric, 0) > 0
  ),
  friends as (
    select other.user_id, count(*) as n
      from conversation_members cm
      join conversations c on c.id = cm.conversation_id and c.kind = 'direct'
      join conversation_members other on other.conversation_id = cm.conversation_id and other.user_id <> me
      join messages m on m.conversation_id = cm.conversation_id
                     and m.created_at >= y_start and m.created_at < y_end
                     and m.deleted_at is null and m.kind <> 'system'
     where cm.user_id = me
     group by other.user_id order by n desc limit 3
  ),
  everyone as (
    select m.sender_id, count(*) as n
      from messages m
      join conversations c on c.id = m.conversation_id and c.kind <> 'ai'
     where m.created_at >= y_start and m.created_at < y_end
       and m.deleted_at is null and m.kind <> 'system'
     group by m.sender_id
  ),
  songs as (
    select song, plays, finished, coalesce((song ->> 'secs')::numeric, 180) as secs
      from music_plays
     where user_id = me and last_played_at >= y_start
  )
  select jsonb_build_object(
    'year', p_year,
    'joined_at', (select created_at from profiles where id = me),
    'name', (select coalesce(display_name, username) from profiles where id = me),
    'messages', (select count(*) from people),
    'photos', (select count(*) from people where kind = 'photo'),
    'stickers', (select count(*) from people where kind = 'sticker'),
    'snaps', (select count(*) from people where kind = 'snap'),
    'drawings', (select count(*) from people where kind = 'photo' and meta ? 'drawing'),
    'voice_notes', (select count(*) from people where kind = 'voice'),
    'voice_minutes', (select round(coalesce(sum(voice_duration), 0) / 60) from people where kind = 'voice'),
    'ai_messages', (select count(*) from mine where conv_kind = 'ai'),
    'active_days', (select count(*) from days),
    'longest_streak', coalesce((select len from streak), 0),
    'busiest_day', (select jsonb_build_object('date', d, 'messages', n) from busiest),
    'busiest_hour', (select h from hours),
    'calls', (select count(*) from calls),
    'call_minutes', (select round(coalesce(sum((meta ->> 'durationSeconds')::numeric), 0) / 60) from calls),
    'video_calls', (select count(*) from calls where meta ->> 'callKind' = 'video'),
    'top_friends', coalesce((
      select jsonb_agg(jsonb_build_object('id', p.id, 'name', coalesce(p.display_name, p.username), 'username', p.username, 'avatar', p.avatar_url, 'messages', f.n) order by f.n desc)
        from friends f join profiles p on p.id = f.user_id
    ), '[]'::jsonb),
    'songs_played', (select coalesce(sum(plays), 0) from songs),
    'music_minutes', (select round(coalesce(sum(finished * secs + greatest(plays - finished, 0) * least(secs, 60)), 0) / 60) from songs),
    'top_songs', coalesce((
      select jsonb_agg(jsonb_build_object('name', song ->> 'name', 'artists', song -> 'artists', 'image', song -> 'image', 'plays', plays) order by plays desc)
        from (select * from songs order by plays desc limit 5) s
    ), '[]'::jsonb),
    'playlists', (select count(*) from music_playlists where user_id = me and created_at < y_end),
    'stories', (select count(*) from stories where author_id = me and created_at >= y_start and created_at < y_end),
    'posts', (select count(*) from posts where author_id = me and created_at >= y_start and created_at < y_end),
    'reactions', (select count(*) from message_reactions where user_id = me and created_at >= y_start and created_at < y_end),
    'lives', (select count(*) from live_streams where host_id = me and created_at >= y_start and created_at < y_end),
    'tv_votes', (select count(*) from tv_source_votes where user_id = me and voted_at >= y_start and voted_at < y_end),
    'ahead_of', (
      select case when count(*) <= 1 then null
                  else round((count(*) filter (where n < (select count(*) from people)))::numeric / (count(*) - 1), 3) end
        from everyone
    ),
    'people_on_pingo', (select count(*) from everyone)
  ) into result;
  return result;
end;
$$;

revoke all on function public.pingo_wrapped_compute(uuid, integer) from public, anon, authenticated;

-- What the app calls: the kept row, or - the first time only - work it out and keep it.
drop function if exists public.pingo_wrapped(integer);
create function public.pingo_wrapped(p_year integer default extract(year from now() at time zone 'Asia/Kolkata')::integer)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  kept jsonb;
begin
  if me is null then
    raise exception 'Sign in to see your Wrapped.' using errcode = '28000';
  end if;
  select stats into kept from wrapped_snapshots where user_id = me and year = p_year;
  if kept is not null then
    return kept;
  end if;
  kept := pingo_wrapped_compute(me, p_year);
  insert into wrapped_snapshots (user_id, year, stats) values (me, p_year, kept)
  on conflict (user_id, year) do nothing;
  return kept;
end;
$$;

revoke all on function public.pingo_wrapped(integer) from public, anon;
grant execute on function public.pingo_wrapped(integer) to authenticated;
