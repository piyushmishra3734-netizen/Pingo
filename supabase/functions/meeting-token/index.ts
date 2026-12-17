/**
 * Mints a LiveKit token for a PINGO meeting (`meet_<id>`).
 *
 * A meeting is not a broadcast: everybody who is in may talk, show their
 * camera and share a screen. "In" is decided by the database, asked with the
 * caller's own token so row level security answers:
 *
 * - the host, always (they may open their room before its time);
 * - anyone whose seat is `admitted`, once the meeting's time has come.
 *
 * Someone in the waiting room, removed, or early gets no token. The native
 * Android screen share asks with `screen: true` and gets `<user>#screen`, a
 * pass that may publish a screen and nothing else (see live-token).
 */

const TTL_SECONDS = 600;
const SCREEN_SUFFIX = "#screen";

interface MeetingTokenRequest {
  meetingId?: string;
  screen?: boolean;
}

interface MeetingRow {
  host_id: string;
  status: string;
  scheduled_for: string | null;
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders(request) });
  }

  const authorization = request.headers.get("Authorization");
  if (!authorization) return json(request, { error: "Sign in required." }, 401);
  const user = await verifyUser(authorization);
  if (!user) return json(request, { error: "Sign in required." }, 401);

  let body: MeetingTokenRequest;
  try {
    body = (await request.json()) as MeetingTokenRequest;
  } catch {
    return json(request, { error: "Expected a JSON body." }, 400);
  }
  const meetingId = body.meetingId?.trim();
  if (!meetingId || !isUuid(meetingId)) return json(request, { error: "meetingId must be a uuid." }, 400);

  const meeting = await readOne<MeetingRow>(
    authorization,
    `meetings?select=host_id,status,scheduled_for&id=eq.${meetingId}&limit=1`,
  );
  if (!meeting) return json(request, { error: "This meeting is not available." }, 403);
  if (meeting.status !== "open") return json(request, { error: "This meeting has ended." }, 410);

  const isHost = meeting.host_id === user.id;
  if (!isHost) {
    if (meeting.scheduled_for && Date.parse(meeting.scheduled_for) > Date.now()) {
      return json(request, { error: "This meeting has not started yet." }, 425);
    }
    const seat = await readOne<{ status: string }>(
      authorization,
      `meeting_participants?select=status&meeting_id=eq.${meetingId}&user_id=eq.${user.id}&limit=1`,
    );
    if (seat?.status !== "admitted") return json(request, { error: "Waiting for the host to let you in." }, 403);
  }

  const url = Deno.env.get("LIVEKIT_URL");
  const apiKey = Deno.env.get("LIVEKIT_API_KEY");
  const apiSecret = Deno.env.get("LIVEKIT_API_SECRET");
  if (!url || !apiKey || !apiSecret) {
    console.error("meeting-token: LIVEKIT_URL, LIVEKIT_API_KEY or LIVEKIT_API_SECRET is unset");
    return json(request, { error: "Meetings are not configured." }, 503);
  }

  const screen = body.screen === true;
  const room = `meet_${meetingId}`;
  const token = await mintToken({
    apiKey,
    apiSecret,
    room,
    identity: screen ? `${user.id}${SCREEN_SUFFIX}` : user.id,
    publish: true,
    screenOnly: screen,
    ttlSeconds: TTL_SECONDS,
  });
  return json(request, { url, token, room, ttl: TTL_SECONDS, role: isHost ? "host" : "member" });
});

/** One row as row level security shows it to the caller. */
async function readOne<T>(authorization: string, path: string): Promise<T | undefined> {
  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !anonKey) return undefined;
  const response = await fetch(`${url}/rest/v1/${path}`, { headers: { Authorization: authorization, apikey: anonKey } });
  if (!response.ok) return undefined;
  const rows = (await response.json()) as T[];
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : undefined;
}

async function verifyUser(authorization: string): Promise<{ id: string } | undefined> {
  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !anonKey) return undefined;

  const response = await fetch(`${url}/auth/v1/user`, {
    headers: { Authorization: authorization, apikey: anonKey },
  });
  if (!response.ok) return undefined;

  const user = (await response.json()) as { id?: string };
  return user.id ? { id: user.id } : undefined;
}

async function mintToken(input: {
  apiKey: string;
  apiSecret: string;
  room: string;
  identity: string;
  /** Hosts and approved guests. Viewers are ears and eyes only. */
  publish: boolean;
  /** The native screen connection: publish a screen, subscribe to nothing. */
  screenOnly?: boolean;
  ttlSeconds: number;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);

  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: input.apiKey,
    sub: input.identity,
    nbf: now - 10,
    exp: now + input.ttlSeconds,
    jti: crypto.randomUUID(),
    video: {
      room: input.room,
      roomJoin: true,
      // A viewer is ears and eyes only. The host is the only publisher.
      canPublish: input.publish,
      canSubscribe: !input.screenOnly,
      canPublishData: !input.screenOnly,
      ...(input.screenOnly ? { canPublishSources: ["screen_share", "screen_share_audio"] } : {}),
      roomAdmin: false,
      roomCreate: false,
    },
  };

  const encoded = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(input.apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(encoded),
  );

  return `${encoded}.${base64urlBytes(new Uint8Array(signature))}`;
}

function base64url(value: string): string {
  return base64urlBytes(new TextEncoder().encode(value));
}

function base64urlBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function corsHeaders(request: Request): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": request.headers.get("Origin") ?? "*",
    "Access-Control-Allow-Headers":
      request.headers.get("Access-Control-Request-Headers") ??
      "authorization, x-client-info, apikey, content-type, x-pingo-client",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
}

function json(request: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(request), "Content-Type": "application/json" },
  });
}
