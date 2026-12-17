-- Files in a live's chat, the way a meeting shares a deck.
--
-- The host attaches a file; it lands on R2 as a `doc` (workers/media) and the
-- comment names it. Who may open it is whoever may read that comment: the host
-- always, and the host's mutuals while the live is on. `visible_chat_media` is
-- what the media Worker asks before it signs a link, so it learns the same rule.

alter table public.live_comments
  add column if not exists file_path text,
  add column if not exists file_name text,
  add column if not exists file_size bigint,
  add column if not exists file_type text;

-- A file is always the poster's own upload, and named.
alter table public.live_comments drop constraint if exists live_comments_file_check;
alter table public.live_comments add constraint live_comments_file_check check (
  file_path is null
  or (
    file_path like ('r2:doc/' || user_id::text || '/%')
    and char_length(coalesce(file_name, '')) between 1 and 200
    and coalesce(file_size, 0) between 0 and 104857600
  )
);

-- Only the host shares files; everyone else comments as before.
drop policy if exists "viewers comment on live lives" on public.live_comments;
create policy "viewers comment on live lives" on public.live_comments
  for insert
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.live_streams s
      where s.id = live_comments.live_id
        and s.status = 'live'
        and (s.host_id = auth.uid() or public.is_mutual(s.host_id))
        and (live_comments.file_path is null or s.host_id = auth.uid())
    )
  );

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
      -- The uploader's own folder.
      a.owner = auth.uid()::text
      -- Or a member of a conversation a message names this file in.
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
      -- Or a file the host shared in a live this person may watch.
      or exists (
        select 1
        from public.live_comments lc
        join public.live_streams s on s.id = lc.live_id
        where lc.file_path = a.path
          and (s.host_id = auth.uid() or (s.status = 'live' and public.is_mutual(s.host_id)))
      )
    );
$function$;

create index if not exists live_comments_file_path_idx on public.live_comments (file_path) where file_path is not null;
