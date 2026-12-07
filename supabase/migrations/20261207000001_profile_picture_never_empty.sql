-- Nobody is left without a face.
--
-- Whenever a profile is created or saved with no picture (a removed photo, an
-- older app that still clears it, a new account), it is given one of PINGO's
-- pictures at random. The app does the same itself; this makes it true however
-- the row is written. The system accounts keep their own look.
--
-- The list matches apps/web/src/features/profile/gamerpics.ts (PICS).

create or replace function public.random_profile_pic()
returns text
language sql
volatile
set search_path = ''
as $$
  select 'https://pingochat.xyz/pfp/2/' || (array[
    'default',
    'crew-02','crew-03','crew-04','crew-05','crew-06','crew-07','crew-08','crew-09','crew-10','crew-11','crew-13',
    'vibes-01','vibes-02','vibes-03','vibes-04','vibes-05','vibes-06','vibes-07','vibes-08',
    'animals-01','animals-02','animals-03','animals-04','animals-05',
    'fantasy-01','fantasy-02','fantasy-03','fantasy-04','fantasy-05'
  ])[1 + floor(random() * 30)::int] || '.webp'
$$;

create or replace function public.profile_picture_never_empty()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (new.avatar_url is null or btrim(new.avatar_url) = '')
     and coalesce(new.username, '') not in ('pingo_ai', 'pingo_feedback') then
    new.avatar_url := public.random_profile_pic();
  end if;
  return new;
end;
$$;

drop trigger if exists profile_picture_never_empty on public.profiles;
create trigger profile_picture_never_empty
  before insert or update of avatar_url on public.profiles
  for each row execute function public.profile_picture_never_empty();
