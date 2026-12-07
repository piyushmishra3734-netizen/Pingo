-- Everyone without a profile picture gets one of PINGO's own, at random.
--
-- The app does the same for new accounts (setup) and for anyone who opens it
-- without one; this covers the people who have not opened it since. The
-- pictures are static files on the site (apps/web/public/pfp/2/), listed here
-- as the app lists them (gamerpics.ts), less crew-12, which was not yet live
-- when this ran. The system accounts keep their own look.

with pics(url) as (
  select 'https://pingochat.xyz/pfp/2/' || name || '.webp'
  from unnest(array[
    'default',
    'crew-02','crew-03','crew-04','crew-05','crew-06','crew-07','crew-08','crew-09','crew-10','crew-11',
    'vibes-01','vibes-02','vibes-03','vibes-04','vibes-05','vibes-06','vibes-07','vibes-08',
    'animals-01','animals-02','animals-03','animals-04','animals-05',
    'fantasy-01','fantasy-02','fantasy-03','fantasy-04','fantasy-05'
  ]) as name
),
numbered as (
  select url, row_number() over () - 1 as n, count(*) over () as total from pics
),
needy as (
  select id, floor(random() * 29)::int as pick
  from public.profiles
  where (avatar_url is null or avatar_url = '')
    and username not in ('pingo_ai', 'pingo_feedback')
)
update public.profiles p
set avatar_url = numbered.url
from needy
join numbered on numbered.n = needy.pick
where p.id = needy.id;
