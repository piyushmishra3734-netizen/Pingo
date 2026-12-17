-- A live that works like a meeting room.
--
-- 1. Who may watch: `friends` (mutuals, as before) or `link` (anyone signed in
--    to PINGO who has the link). Every rule that said "a mutual of the host"
--    now says "a mutual, or anyone when the live is open by link". Nobody is
--    notified beyond mutuals; an open live is found through its link.
-- 2. Recording: the host records on their own device; `recording_since` tells
--    everyone in the room, the way a meeting app shows that it is recording.

alter table public.live_streams
  add column if not exists audience text not null default 'friends',
  add column if not exists recording_since timestamptz;

alter table public.live_streams drop constraint if exists live_streams_audience_check;
alter table public.live_streams add constraint live_streams_audience_check check (audience in ('friends', 'link'));

-- One place for the rule, so the policies below cannot drift apart.
create or replace function public.can_watch_live(p_host uuid, p_status text, p_audience text)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select auth.uid() is not null
     and (
       p_host = auth.uid()
       or (p_status = 'live' and (p_audience = 'link' or public.is_mutual(p_host)))
     );
$$;

drop policy if exists "live streams are visible to mutuals" on public.live_streams;
create policy "live streams are visible to mutuals" on public.live_streams
  for select using (public.can_watch_live(host_id, status, audience));

drop policy if exists "live comments are visible with the live" on public.live_comments;
create policy "live comments are visible with the live" on public.live_comments
  for select using (
    exists (select 1 from public.live_streams s where s.id = live_comments.live_id and public.can_watch_live(s.host_id, s.status, s.audience))
  );

drop policy if exists "viewers comment on live lives" on public.live_comments;
create policy "viewers comment on live lives" on public.live_comments
  for insert with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.live_streams s
      where s.id = live_comments.live_id
        and s.status = 'live'
        and public.can_watch_live(s.host_id, s.status, s.audience)
        and (live_comments.file_path is null or s.host_id = auth.uid())
    )
  );

drop policy if exists "guests visible with the live" on public.live_guests;
create policy "guests visible with the live" on public.live_guests
  for select using (
    exists (select 1 from public.live_streams s where s.id = live_guests.live_id and public.can_watch_live(s.host_id, s.status, s.audience))
  );

drop policy if exists "viewers request to join" on public.live_guests;
create policy "viewers request to join" on public.live_guests
  for insert with check (
    user_id = auth.uid()
    and status = 'requested'
    and exists (
      select 1 from public.live_streams s
      where s.id = live_guests.live_id
        and s.status = 'live'
        and s.host_id <> auth.uid()
        and public.can_watch_live(s.host_id, s.status, s.audience)
    )
  );

-- Files shared in a live open for whoever may watch it.
create or replace function public.visible_chat_media(p_paths text[])
returns setof text
language sql
stable
security definer
set search_path to 'public'
as $function$
  with asked as (
    select distinct p as path, split_part(p, '/', 2) as owner
    from unnest(coalesce(p_paths, '{}'::text[])) as p
    where p like 'r2:%'
    limit 200
  )
  select a.path
  from asked a
  where auth.uid() is not null
    and (
      a.owner = auth.uid()::text
      or exists (
        select 1
        from public.messages m
        join public.conversation_members cm
          on cm.conversation_id = m.conversation_id
         and cm.user_id = auth.uid()
        where m.photo_path = a.path
           or m.file_path = a.path
           or m.voice_path = a.path
           or m.snap_path = a.path
      )
      or exists (
        select 1
        from public.live_comments lc
        join public.live_streams s on s.id = lc.live_id
        where lc.file_path = a.path
          and public.can_watch_live(s.host_id, s.status, s.audience)
      )
    );
$function$;
