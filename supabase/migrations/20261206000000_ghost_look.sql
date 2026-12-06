-- PINGO: a joke setting - make your own profile look like a deleted account.
--
-- Nothing is deleted. The account, its chats and its friends all work as
-- before; other people looking at the profile page just see the look of a
-- deleted one (blank face, no cover, no badge, zero friends and groups).
-- Off by default, and each person can only switch it for themselves.

alter table public.profiles
  add column if not exists ghost_look boolean not null default false;

grant update (ghost_look) on public.profiles to authenticated;
