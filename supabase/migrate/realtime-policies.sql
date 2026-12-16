-- The policies on realtime.messages, for the NEW project after the restore.
--
-- They live in the `realtime` schema, so a --schema=public dump never carries
-- them, and the second move (2026-12-16) went without them: every private
-- channel (calls, activity notifications) was refused with "You do not have
-- permissions to read from this Channel topic", and the app kept retrying.
-- Same as the last migrations left them (20261008120000, 20261117000000).

drop policy if exists "receive on own call topic" on realtime.messages;
create policy "receive on own call topic"
  on realtime.messages for select to authenticated
  using (realtime.topic() = 'call:' || auth.uid()::text and realtime.messages.extension = 'broadcast');

drop policy if exists "send to any call topic" on realtime.messages;
create policy "send to any call topic"
  on realtime.messages for insert to authenticated
  with check (
    realtime.topic() like 'call:%'
    and realtime.messages.extension = 'broadcast'
    and public.may_call(auth.uid(), nullif(split_part(realtime.topic(), ':', 2), '')::uuid)
  );

drop policy if exists "receive own notification topic" on realtime.messages;
create policy "receive own notification topic"
  on realtime.messages for select to authenticated
  using (realtime.topic() = 'notifications:' || auth.uid()::text and extension = 'broadcast');

-- Check: expect 3 rows.
select policyname, cmd from pg_policies where schemaname = 'realtime' order by policyname;
