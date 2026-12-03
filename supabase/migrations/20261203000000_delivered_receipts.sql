-- Delivered receipts: the grey double tick.
--
-- Until now a message was `sent` until the other side's read cursor passed it,
-- so the ticks went one grey, then two coloured - there was no "it reached
-- their phone" in between, because nothing recorded it. This is that record,
-- kept the way reads are: one watermark per member, not a row per message.
--
-- `last_delivered_at`: everything from other people at or before it has
-- reached at least one of this member's devices. Moved by
--   - the app, whenever it is running and receives or loads messages
--     (`mark_delivered`), and
--   - the Android app's push receiver, which runs even with the app closed, via
--     `push-action` (`mark_delivered_as`) - the same device-key check as the
--     notification's Reply and Mark as read buttons.
--
-- Like the read cursor (20261116000000), it moves only when it passes
-- something new from somebody else: every move is a `conversation_members`
-- update fanned out over realtime to every member, so a move that delivers
-- nothing would be pure cost.

alter table public.conversation_members
  add column if not exists last_delivered_at timestamptz;

/*
 * Mine, in the given conversations, or in all of mine when `convs` is null.
 * Returns how many cursors moved.
 */
create or replace function public.mark_delivered(convs uuid[] default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  moved integer;
begin
  if me is null then
    raise exception 'not authenticated';
  end if;

  update public.conversation_members m
  set last_delivered_at = now()
  where m.user_id = me
    and m.deleted_at is null
    and (convs is null or m.conversation_id = any(convs))
    and exists (
      select 1
      from public.messages msg
      where msg.conversation_id = m.conversation_id
        and msg.sender_id <> me
        and msg.created_at > greatest(coalesce(m.last_delivered_at, '-infinity'), m.last_read_at)
        and msg.created_at <= now()
    );
  get diagnostics moved = row_count;
  return moved;
end;
$$;

revoke all on function public.mark_delivered(uuid[]) from public, anon;
grant execute on function public.mark_delivered(uuid[]) to authenticated;

/*
 * The same for a given account, from the push receiver. Service role only:
 * `push-action` has checked the device's key before it calls this.
 */
create or replace function public.mark_delivered_as(target_user uuid, conv uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.conversation_members m
  set last_delivered_at = now()
  where m.user_id = target_user
    and m.conversation_id = conv
    and exists (
      select 1
      from public.messages msg
      where msg.conversation_id = conv
        and msg.sender_id <> target_user
        and msg.created_at > greatest(coalesce(m.last_delivered_at, '-infinity'), m.last_read_at)
        and msg.created_at <= now()
    );
end;
$$;

revoke all on function public.mark_delivered_as(uuid, uuid) from public, anon, authenticated;
