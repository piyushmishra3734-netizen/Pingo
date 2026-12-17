-- Meetings: PINGO's Zoom.
--
-- A live is one person broadcasting to friends. A meeting is a room anyone with
-- its link can walk into, where everybody may talk:
--
--   meetings              one per room; a short code makes the link (/meet/<code>)
--   meeting_participants  who is in, who is waiting at the door, who raised a hand
--   meeting_messages      the chat, with files the way the live chat has them
--
-- Access is `public` (the link is the ticket) or `private` (the link takes you
-- to a waiting room; the host lets you in). A meeting may be scheduled: before
-- its time the link shows when it starts; from then on anyone may join whether
-- or not the host is there yet, and the host may come and go.
--
-- Everything that decides who may do what lives in the security-definer
-- functions below, so the link (which RLS cannot see) is checked in one place.

create table if not exists public.meetings (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  host_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '',
  access text not null default 'public' check (access in ('public', 'private')),
  scheduled_for timestamptz,
  status text not null default 'open' check (status in ('open', 'ended')),
  locked boolean not null default false,
  recording_since timestamptz,
  started_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  constraint meetings_title_check check (char_length(title) <= 120)
);

create index if not exists meetings_host_idx on public.meetings (host_id, scheduled_for);

create table if not exists public.meeting_participants (
  meeting_id uuid not null references public.meetings (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null default 'waiting' check (status in ('waiting', 'admitted', 'denied', 'left', 'removed')),
  hand_raised_at timestamptz,
  joined_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (meeting_id, user_id)
);

create table if not exists public.meeting_messages (
  id uuid primary key default gen_random_uuid(),
  meeting_id uuid not null references public.meetings (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  body text not null check (char_length(body) between 1 and 1000),
  file_path text,
  file_name text,
  file_size bigint,
  file_type text,
  created_at timestamptz not null default now(),
  constraint meeting_messages_file_check check (
    file_path is null
    or (
      file_path like ('r2:doc/' || user_id::text || '/%')
      and char_length(coalesce(file_name, '')) between 1 and 200
      and coalesce(file_size, 0) between 0 and 104857600
    )
  )
);

create index if not exists meeting_messages_meeting_idx on public.meeting_messages (meeting_id, created_at);

alter table public.meetings enable row level security;
alter table public.meeting_participants enable row level security;
alter table public.meeting_messages enable row level security;

-- In the room: the host, or someone the door let in.
create or replace function public.in_meeting(p_meeting uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select auth.uid() is not null and (
    exists (select 1 from public.meetings m where m.id = p_meeting and m.host_id = auth.uid())
    or exists (
      select 1 from public.meeting_participants p
      where p.meeting_id = p_meeting and p.user_id = auth.uid() and p.status = 'admitted'
    )
  );
$$;

create or replace function public.hosts_meeting(p_meeting uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select exists (select 1 from public.meetings m where m.id = p_meeting and m.host_id = auth.uid());
$$;

-- meetings: the host, and whoever is in (or at the door of) the room.
drop policy if exists "meetings visible to host and people in it" on public.meetings;
create policy "meetings visible to host and people in it" on public.meetings
  for select using (
    host_id = auth.uid()
    or exists (select 1 from public.meeting_participants p where p.meeting_id = meetings.id and p.user_id = auth.uid())
  );

drop policy if exists "hosts change their meeting" on public.meetings;
create policy "hosts change their meeting" on public.meetings
  for update using (host_id = auth.uid()) with check (host_id = auth.uid());

drop policy if exists "hosts delete their meeting" on public.meetings;
create policy "hosts delete their meeting" on public.meetings
  for delete using (host_id = auth.uid());

-- participants: everyone in the room sees the list; someone waiting sees their own row.
drop policy if exists "participants visible in the room" on public.meeting_participants;
create policy "participants visible in the room" on public.meeting_participants
  for select using (user_id = auth.uid() or public.in_meeting(meeting_id));

-- Yourself: raise or lower your hand, leave. Status changes beyond leaving go through the host.
drop policy if exists "participants update themselves" on public.meeting_participants;
create policy "participants update themselves" on public.meeting_participants
  for update using (user_id = auth.uid()) with check (user_id = auth.uid() and status in ('admitted', 'left', 'waiting'));

drop policy if exists "hosts manage the door" on public.meeting_participants;
create policy "hosts manage the door" on public.meeting_participants
  for update using (public.hosts_meeting(meeting_id)) with check (public.hosts_meeting(meeting_id));

-- A participant cannot let themselves in: only the host turns waiting into admitted.
create or replace function public.meeting_participants_guard()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  new.updated_at := now();
  -- The host, and join_meeting (which has already decided), pass.
  if auth.uid() is null or public.hosts_meeting(new.meeting_id) or current_setting('pingo.meeting_join', true) = '1' then
    return new;
  end if;
  if new.meeting_id is distinct from old.meeting_id or new.user_id is distinct from old.user_id then
    raise exception 'A seat cannot move.' using errcode = '42501';
  end if;
  if new.status is distinct from old.status
     and not (new.status = 'left' or (old.status = 'left' and new.status = 'admitted' and exists (
       select 1 from public.meetings m where m.id = new.meeting_id and m.access = 'public' and not m.locked and m.status = 'open'
     ))) then
    raise exception 'Only the host can let you in.' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists meeting_participants_guard on public.meeting_participants;
create trigger meeting_participants_guard
  before update on public.meeting_participants
  for each row execute function public.meeting_participants_guard();

-- messages: people in the room read and write; only their own files.
drop policy if exists "messages visible in the room" on public.meeting_messages;
create policy "messages visible in the room" on public.meeting_messages
  for select using (public.in_meeting(meeting_id));

drop policy if exists "people in the room write" on public.meeting_messages;
create policy "people in the room write" on public.meeting_messages
  for insert with check (
    user_id = auth.uid()
    and public.in_meeting(meeting_id)
    and exists (select 1 from public.meetings m where m.id = meeting_id and m.status = 'open')
  );

-- A link-friendly code: abc-defg-hij, like a meeting app's.
create or replace function public.new_meeting_code()
returns text
language plpgsql
as $$
declare
  letters constant text := 'abcdefghijkmnopqrstuvwxyz';
  out text := '';
  i int;
begin
  for i in 1..10 loop
    out := out || substr(letters, 1 + floor(random() * length(letters))::int, 1);
    if i = 3 or i = 7 then out := out || '-'; end if;
  end loop;
  return out;
end;
$$;

create or replace function public.create_meeting(p_title text, p_access text, p_scheduled_for timestamptz)
returns public.meetings
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  made public.meetings;
  attempt int := 0;
begin
  if auth.uid() is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if p_access not in ('public', 'private') then
    raise exception 'Unknown access.' using errcode = '22023';
  end if;
  loop
    attempt := attempt + 1;
    begin
      insert into public.meetings (code, host_id, title, access, scheduled_for)
      values (public.new_meeting_code(), auth.uid(), left(coalesce(trim(p_title), ''), 120), p_access, p_scheduled_for)
      returning * into made;
      exit;
    exception when unique_violation then
      if attempt > 5 then raise; end if;
    end;
  end loop;
  insert into public.meeting_participants (meeting_id, user_id, status, joined_at)
  values (made.id, auth.uid(), 'admitted', null);
  return made;
end;
$$;

-- What the link shows before you are in: enough to draw the door, nothing more.
create or replace function public.meeting_by_code(p_code text)
returns table (
  id uuid,
  code text,
  title text,
  host_id uuid,
  host_name text,
  host_avatar text,
  access text,
  scheduled_for timestamptz,
  status text,
  locked boolean,
  is_host boolean,
  my_status text
)
language sql
stable
security definer
set search_path to 'public'
as $$
  select m.id, m.code, m.title, m.host_id, pr.display_name, pr.avatar_url, m.access, m.scheduled_for, m.status, m.locked,
         m.host_id = auth.uid(),
         (select p.status from public.meeting_participants p where p.meeting_id = m.id and p.user_id = auth.uid())
  from public.meetings m
  left join public.profiles pr on pr.id = m.host_id
  where auth.uid() is not null and m.code = lower(trim(p_code));
$$;

-- Walking through the door. Returns where you stand: admitted, waiting, or why not.
create or replace function public.join_meeting(p_code text)
returns text
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  m public.meetings;
  current_status text;
  next_status text;
begin
  if auth.uid() is null then
    return 'signed_out';
  end if;
  select * into m from public.meetings where code = lower(trim(p_code));
  if not found then
    return 'not_found';
  end if;
  if m.status = 'ended' then
    return 'ended';
  end if;

  if m.host_id = auth.uid() then
    next_status := 'admitted';
  else
    if m.scheduled_for is not null and m.scheduled_for > now() then
      return 'not_started';
    end if;
    select status into current_status from public.meeting_participants where meeting_id = m.id and user_id = auth.uid();
    if current_status in ('removed', 'denied') then
      return current_status;
    end if;
    if current_status = 'admitted' then
      next_status := 'admitted';
    elsif m.locked then
      return 'locked';
    elsif m.access = 'public' then
      next_status := 'admitted';
    else
      next_status := 'waiting';
    end if;
  end if;

  perform set_config('pingo.meeting_join', '1', true);
  insert into public.meeting_participants (meeting_id, user_id, status, joined_at)
  values (m.id, auth.uid(), next_status, case when next_status = 'admitted' then now() end)
  on conflict (meeting_id, user_id) do update
    set status = excluded.status,
        joined_at = coalesce(public.meeting_participants.joined_at, excluded.joined_at),
        hand_raised_at = null;

  if m.started_at is null and next_status = 'admitted' then
    update public.meetings set started_at = now() where id = m.id and started_at is null;
  end if;
  perform set_config('pingo.meeting_join', '', true);
  return next_status;
end;
$$;

-- Files shared in a meeting open for whoever is in it.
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
      or exists (
        select 1 from public.meeting_messages mm
        where mm.file_path = a.path and public.in_meeting(mm.meeting_id)
      )
    );
$function$;

grant execute on function public.create_meeting(text, text, timestamptz) to authenticated;
grant execute on function public.meeting_by_code(text) to authenticated;
grant execute on function public.join_meeting(text) to authenticated;

-- The room hears its own changes: the door, hands, the chat, the meeting ending.
do $$
begin
  begin alter publication supabase_realtime add table public.meetings; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.meeting_participants; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.meeting_messages; exception when duplicate_object then null; end;
end $$;
