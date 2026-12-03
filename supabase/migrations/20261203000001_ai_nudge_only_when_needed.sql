-- The ai-nudge job (every 30 minutes, when switched on) called the edge
-- function every round, and the edge function then asked the database who to
-- nudge - usually nobody. Asking first, here, skips the HTTP call and the edge
-- function run whenever there is nothing to do. The edge function still picks
-- its own candidates; this is only a cheap "is there anybody at all".

create or replace function public.ai_nudge_tick()
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  secret text;
begin
  -- Nobody to nudge this round: no call to the edge function at all.
  if not exists (select 1 from public.ai_nudge_candidates(1)) then
    return;
  end if;
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'push_trigger_secret';
  if secret is null then
    return;
  end if;
  perform net.http_post(
    url := 'https://gpijpmepzowwhvgkriqu.supabase.co/functions/v1/ai-nudge',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-pingo-push-secret', secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
exception when others then
  null;
end;
$$;
