-- Keep only the last month of chats, on the NEW project, after the restore.
--
-- Run it in the new project's SQL editor once dump-restore.sh has finished and
-- the counts matched. It never touches the old project, so the full history is
-- still there to go back to.
--
-- Why after the restore rather than a smaller dump: pg_dump copies tables
-- whole, and a dump that leaves rows out by hand is how a reply ends up
-- pointing at a message that is not there. Here the database does it, and
-- every table that points at messages (reactions, replies, receipts, AI
-- feedback, account wraps) is declared ON DELETE CASCADE or SET NULL, so its
-- rows go with the message. No trigger runs on a message delete, so nothing
-- else (pushes, media sweeps) fires.
--
-- Accounts, profiles, conversations, groups and settings all stay. A chat
-- whose last message is older than a month stays in the list, empty.

-- 1. What it will remove. Read this first.
select
  count(*)                                                    as messages_now,
  count(*) filter (where created_at <  now() - interval '30 days') as older_than_a_month,
  count(*) filter (where created_at >= now() - interval '30 days') as kept,
  min(created_at)                                             as oldest,
  max(created_at)                                             as newest
from public.messages;

-- 2. Remove them. One transaction: all of it, or none.
begin;
delete from public.messages where created_at < now() - interval '30 days';
delete from public.notifications where created_at < now() - interval '30 days';
commit;

-- 3. Give the space back and refresh the planner's numbers.
vacuum (analyze) public.messages;
vacuum (analyze) public.notifications;

-- 4. Check: nothing older than a month, and the size now.
select count(*) as messages, min(created_at) as oldest from public.messages;
select pg_size_pretty(pg_database_size(current_database())) as database_size;
