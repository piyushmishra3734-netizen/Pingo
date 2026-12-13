/**
 * The weather for the camera's Weather filter.
 *
 * ## Why the edge asks, not the phone
 *
 * Cloudflare already places every request by its network (`request.cf`), so the
 * camera can show the weather with no location prompt at all. The forecast is
 * fetched from Open-Meteo (free, no key) by this function, so the person's own
 * address never reaches a third party - only Cloudflare's does.
 *
 * A phone that has already allowed location may send `lat` and `lon`, rounded
 * to two decimals (about a kilometre) by the app; those are used instead, and
 * the city is left out because the network's city may not be where they are.
 *
 * Answers are cached at the edge per rounded place for ten minutes.
 */

interface Cf { latitude?: string; longitude?: string; city?: string }

const coord = (raw: string | null | undefined, limit: number): number | undefined => {
  if (raw == null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && Math.abs(n) <= limit ? Math.round(n * 100) / 100 : undefined;
};

const json = (body: unknown, status = 200, maxAge = 600) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status === 200 ? `private, max-age=${maxAge}` : 'no-store',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    },
  });

export const onRequestGet = async (context: { request: Request }): Promise<Response> => {
  const url = new URL(context.request.url);
  const cf = (context.request as Request & { cf?: Cf }).cf;
  const asked = coord(url.searchParams.get('lat'), 90) !== undefined && coord(url.searchParams.get('lon'), 180) !== undefined;
  const lat = asked ? coord(url.searchParams.get('lat'), 90) : coord(cf?.latitude, 90);
  const lon = asked ? coord(url.searchParams.get('lon'), 180) : coord(cf?.longitude, 180);
  if (lat === undefined || lon === undefined) return json({ error: 'no-place' }, 404);

  const api = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=4&timezone=auto`;
  try {
    const r = await fetch(api, {
      signal: AbortSignal.timeout(5000),
      cf: { cacheTtl: 600, cacheEverything: true },
    } as RequestInit);
    if (!r.ok) return json({ error: 'upstream' }, 502);
    const d = (await r.json()) as {
      current?: { temperature_2m?: number; weather_code?: number; is_day?: number };
      daily?: { time?: string[]; weather_code?: number[]; temperature_2m_max?: number[]; temperature_2m_min?: number[] };
    };
    const c = d.current;
    if (typeof c?.temperature_2m !== 'number' || typeof c.weather_code !== 'number') return json({ error: 'upstream' }, 502);
    // The next three days, for the forecast style. Today (the first row) is already "now".
    const dl = d.daily, days: { date: string; code: number; max: number; min: number }[] = [];
    for (let i = 1; i < 4; i++) {
      const date = dl?.time?.[i], code = dl?.weather_code?.[i], max = dl?.temperature_2m_max?.[i], min = dl?.temperature_2m_min?.[i];
      if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && typeof code === 'number' && typeof max === 'number' && typeof min === 'number') days.push({ date, code, max, min });
    }
    return json({
      temp: c.temperature_2m,
      code: c.weather_code,
      day: c.is_day !== 0,
      ...(days.length ? { days } : {}),
      ...(!asked && cf?.city ? { city: cf.city } : {}),
    });
  } catch {
    return json({ error: 'upstream' }, 502);
  }
};
