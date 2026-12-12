package chat.pingo.app;

import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import okhttp3.Dns;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * PINGO TV — the MovieBox proxy, inside the Android app.
 *
 * The CDN behind MovieBox blocks datacenter ranges (Render/AWS answers 426,
 * Cloudflare 429) but allows a phone's own connection. So the proxy runs here:
 * the WebView asks {@code http://127.0.0.1:<port>}, this plugin fetches
 * MovieBox from the phone's IP, and the film never touches Supabase.
 *
 * <p>Same flow as {@code supabase/functions/tv-hindi}:
 *
 * <ol>
 *   <li>{@code tmdb_id} and {@code type} arrive from the page.</li>
 *   <li>TMDB is asked for the title, through Supabase's {@code tmdb} function
 *       so no token is needed here.</li>
 *   <li>MovieBox is searched, the best Hindi match is picked, and
 *       {@code /subject/play} is asked whether that exact episode has a
 *       stream.</li>
 *   <li>The stream is handed back as a URL on this server's own
 *       {@code /stream}, which fetches it with the Referer the CDN demands and
 *       copies the bytes straight to the socket — no buffering, so a 1.4 GB
 *       film starts as fast as the CDN answers.</li>
 * </ol>
 *
 * <p>Bound to 127.0.0.1 only: nothing on the network can reach it.
 */
@CapacitorPlugin(name = "MovieBoxProxy")
public class MovieBoxProxyPlugin extends Plugin {

    private static final String TAG = "MovieBoxProxy";
    private static final String UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";
    private static final String CLIENT_INFO = "{\"timezone\":\"Asia/Calcutta\"}";
    private static final String MOVIEBOX_API = "https://h5-api.aoneroom.com/wefeed-h5api-bff";
    private static final String MOVIEBOX_HOST = "moviebox.ph";
    private static final String SUPABASE_URL = "https://gpijpmepzowwhvgkriqu.supabase.co";
    private static final String SUPABASE_ANON_KEY =
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdwaWpwbWVwem93d2h2Z2tyaXF1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg4NTAwNzIsImV4cCI6MjEwNDQyNjA3Mn0.GcgRHHIalzDUyLpXzJS-FW6ocq1w8FMrgFSoqxaVIYs";

    /*
     * DNS-over-HTTPS, because Jio and similar carriers answer the CDN's
     * hostname with a block page.
     *
     * The lookup goes to Cloudflare (1.1.1.1) and Google (8.8.8.8) by literal
     * IP, so it needs no DNS of its own and cannot be blocked by the same
     * resolver that is blocking the CDN. OkHttp keeps the real hostname for the
     * Host header and SNI, so the CDN still sees the name it expects.
     */
    private static final OkHttpClient SYSTEM_CLIENT = new OkHttpClient();
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .dns(MovieBoxProxyPlugin::dohLookup)
            .build();

    private static List<InetAddress> dohLookup(String hostname) throws UnknownHostException {
        String[] endpoints = {
                "https://1.1.1.1/dns-query?name=" + hostname + "&type=A",
                "https://8.8.8.8/resolve?name=" + hostname + "&type=A",
        };
        for (String endpoint : endpoints) {
            try {
                Request request = new Request.Builder()
                        .url(endpoint)
                        .header("accept", "application/dns-json")
                        .build();
                try (Response response = SYSTEM_CLIENT.newCall(request).execute()) {
                    ResponseBody body = response.body();
                    if (!response.isSuccessful() || body == null) continue;
                    JSONObject json = new JSONObject(body.string());
                    JSONArray answers = json.optJSONArray("Answer");
                    if (answers == null) continue;
                    List<InetAddress> out = new ArrayList<>();
                    for (int i = 0; i < answers.length(); i++) {
                        JSONObject answer = answers.optJSONObject(i);
                        if (answer != null && answer.optInt("type") == 1) {
                            out.add(InetAddress.getByName(answer.optString("data")));
                        }
                    }
                    if (!out.isEmpty()) return out;
                }
            } catch (Exception ignored) {
                // Try the next endpoint, then the system resolver.
            }
        }
        return Dns.SYSTEM.lookup(hostname);
    }

    private ServerSocket server;
    private Thread acceptThread;
    private volatile int port;

    @PluginMethod
    public void start(PluginCall call) {
        if (server != null && !server.isClosed()) {
            JSObject ret = new JSObject();
            ret.put("port", port);
            call.resolve(ret);
            return;
        }
        try {
            server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            port = server.getLocalPort();
            acceptThread = new Thread(this::acceptLoop, "pingo-moviebox");
            acceptThread.setDaemon(true);
            acceptThread.start();

            // Warm it: the DNS answer and MovieBox's guest token are fetched now, while PINGO TV opens,
            // so the first film does not wait for them.
            Thread warm = new Thread(this::guestToken, "pingo-moviebox-warm");
            warm.setDaemon(true);
            warm.start();

            JSObject ret = new JSObject();
            ret.put("port", port);
            call.resolve(ret);
        } catch (Exception failed) {
            call.reject("MovieBox proxy did not start: " + failed.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        closeServer();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        closeServer();
        super.handleOnDestroy();
    }

    private void closeServer() {
        try {
            if (server != null) server.close();
        } catch (IOException ignored) {
            // Already closed.
        }
        server = null;
        port = 0;
    }

    private void acceptLoop() {
        while (server != null && !server.isClosed()) {
            try {
                Socket socket = server.accept();
                Thread worker = new Thread(() -> handle(socket), "pingo-moviebox-req");
                worker.setDaemon(true);
                worker.start();
            } catch (IOException stopped) {
                return;
            }
        }
    }

    // ---------------------------------------------------------------------
    // HTTP server
    // ---------------------------------------------------------------------

    private void handle(Socket socket) {
        try (Socket client = socket) {
            client.setSoTimeout(30_000);
            BufferedInputStream in = new BufferedInputStream(client.getInputStream());
            OutputStream out = new BufferedOutputStream(client.getOutputStream());

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0];
            String target = parts[1];

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    headers.put(line.substring(0, colon).trim().toLowerCase(Locale.ROOT), line.substring(colon + 1).trim());
                }
            }

            if ("OPTIONS".equalsIgnoreCase(method)) {
                writeEmpty(out, 204);
                return;
            }
            if (!"GET".equalsIgnoreCase(method)) {
                writeJson(out, 405, "{\"error\":\"Method not allowed\"}");
                return;
            }

            int q = target.indexOf('?');
            String path = q >= 0 ? target.substring(0, q) : target;
            Map<String, String> query = parseQuery(q >= 0 ? target.substring(q + 1) : "");

            if ("/health".equals(path)) {
                writeJson(out, 200, "{\"ok\":true}");
                return;
            }
            if ("/stream".equals(path)) {
                proxyStream(out, query.get("u"), query.get("r"), headers.get("range"));
                return;
            }
            resolve(out, query);
        } catch (Exception failed) {
            Log.w(TAG, "request failed", failed);
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') buffer.write(c);
        }
        if (c == -1 && buffer.size() == 0) return null;
        return buffer.toString(StandardCharsets.UTF_8.name());
    }

    private static Map<String, String> parseQuery(String raw) {
        Map<String, String> out = new HashMap<>();
        if (raw == null || raw.isEmpty()) return out;
        for (String pair : raw.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            try {
                out.put(
                        URLDecoder.decode(pair.substring(0, eq), "UTF-8"),
                        URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
            } catch (Exception ignored) {
                // A malformed pair is simply not a parameter.
            }
        }
        return out;
    }

    private static void writeJson(OutputStream out, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + status + " " + reason(status) + "\r\n"
                + "Content-Type: application/json\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Headers: *\r\n"
                + "Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(bytes);
        out.flush();
    }

    private static void writeEmpty(OutputStream out, int status) throws IOException {
        String head = "HTTP/1.1 " + status + " " + reason(status) + "\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Headers: *\r\n"
                + "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
                + "Content-Length: 0\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static String reason(int status) {
        switch (status) {
            case 200: return "OK";
            case 204: return "No Content";
            case 206: return "Partial Content";
            case 400: return "Bad Request";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 502: return "Bad Gateway";
            default: return "OK";
        }
    }

    // ---------------------------------------------------------------------
    // The stream, copied straight through
    // ---------------------------------------------------------------------

    private void proxyStream(OutputStream out, String target, String referer, String range) throws IOException {
        if (target == null || !target.matches("^https://[a-z0-9.-]+\\.(hakunaymatata\\.com|aoneroom\\.com|moviebox\\.ph|mzfi\\.me)/.*")) {
            writeJson(out, 403, "{\"error\":\"host not allowed\"}");
            return;
        }

        Request.Builder builder = new Request.Builder()
                .url(target)
                .header("User-Agent", UA);
        if (referer != null && !referer.isEmpty()) builder.header("Referer", referer);
        if (range != null && !range.isEmpty()) builder.header("Range", range);

        try (Response response = CLIENT.newCall(builder.build()).execute()) {
            int status = response.code();
            if (status >= 400) {
                writeJson(out, 502, "{\"error\":\"upstream " + status + "\"}");
                return;
            }

            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
            copyHeader(response, head, "Content-Type");
            copyHeader(response, head, "Content-Length");
            copyHeader(response, head, "Content-Range");
            copyHeader(response, head, "Accept-Ranges");
            copyHeader(response, head, "ETag");
            copyHeader(response, head, "Last-Modified");
            head.append("Access-Control-Allow-Origin: *\r\n");
            head.append("Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n");
            head.append("Connection: close\r\n\r\n");
            out.write(head.toString().getBytes(StandardCharsets.UTF_8));

            ResponseBody body = response.body();
            if (body == null) return;
            try (InputStream stream = body.byteStream()) {
                byte[] chunk = new byte[64 * 1024];
                int read;
                while ((read = stream.read(chunk)) != -1) {
                    out.write(chunk, 0, read);
                    out.flush();
                }
            }
        }
    }

    private static void copyHeader(Response response, StringBuilder head, String name) {
        String value = response.header(name);
        if (value != null && !value.isEmpty()) head.append(name).append(": ").append(value).append("\r\n");
    }

    // ---------------------------------------------------------------------
    // Resolve: TMDB -> MovieBox -> a stream URL
    // ---------------------------------------------------------------------

    private void resolve(OutputStream out, Map<String, String> query) throws Exception {
        String tmdbId = query.get("tmdb_id");
        String type = "tv".equals(query.get("type")) ? "tv" : "movie";
        int season = Math.max(1, parseInt(query.get("season"), 1));
        int episode = Math.max(1, parseInt(query.get("episode"), 1));
        // The viewer's language: "hi", "en" or "any". Older apps send nothing, and wanted Hindi.
        String lang = query.get("lang");
        if (lang == null || !lang.matches("[a-z]{2}|any")) lang = "hi";

        if (tmdbId == null || !tmdbId.matches("\\d+")) {
            writeJson(out, 400, "{\"error\":\"tmdb_id is required\"}");
            return;
        }

        JSONObject details = tmdbDetails(type, tmdbId);
        String title = firstNonEmpty(
                details == null ? null : details.optString("title", null),
                details == null ? null : details.optString("name", null),
                details == null ? null : details.optString("original_title", null),
                details == null ? null : details.optString("original_name", null));
        if (title == null || title.isEmpty()) {
            writeJson(out, 404, "{\"error\":\"title not found\"}");
            return;
        }

        String bearer = guestToken();
        if (bearer == null) {
            writeJson(out, 502, "{\"error\":\"MovieBox is not answering\"}");
            return;
        }

        int year = yearOf(firstNonEmpty(
                details.optString("release_date", null),
                details.optString("first_air_date", null)));
        int wantedType = "tv".equals(type) ? 2 : 1;
        String originalLanguage = details.optString("original_language", "");

        List<JSONObject> ranked = new ArrayList<>();
        for (JSONObject item : search(title, bearer)) {
            if (item.optInt("subjectType", 0) != wantedType) continue;
            String subjectId = item.optString("subjectId", null);
            String detailPath = item.optString("detailPath", null);
            if (subjectId == null || detailPath == null) continue;
            // MovieBox keeps every dub as its own title ("Leo [Tamil]", "Leo [Hindi]"): only the asked-for one counts.
            String dub = dubOf(item.optString("title", ""), originalLanguage);
            if (!"any".equals(lang) && !lang.equals(dub)) continue;
            int score = score(item, title, type, season, year, lang);
            if (score < 50) continue;
            item.put("__dub", dub == null ? "" : dub);
            item.put("__score", score);
            ranked.add(item);
        }
        Collections.sort(ranked, (a, b) -> b.optInt("__score", 0) - a.optInt("__score", 0));

        int se = "tv".equals(type) ? season : 0;
        int ep = "tv".equals(type) ? episode : 0;

        for (int i = 0; i < Math.min(4, ranked.size()); i++) {
            JSONObject item = ranked.get(i);
            JSONObject check = playCheck(
                    item.optString("subjectId"),
                    item.optString("detailPath"),
                    se,
                    ep,
                    bearer);
            if (check == null) continue;

            JSONArray streams = check.optJSONArray("streams");
            if (streams == null || streams.length() == 0) continue;
            String referer = check.optString("referer", "");

            /*
             * Every quality the API offered, best first — not only the best
             * one. The player's quality menu is built from these, so a film
             * with 360p, 480p and 1080p shows all three.
             */
            JSONArray sources = new JSONArray();
            for (int j = 0; j < streams.length(); j++) {
                JSONObject stream = streams.optJSONObject(j);
                if (stream == null) continue;
                String streamUrl = stream.optString("url", null);
                if (streamUrl == null || streamUrl.isEmpty()) continue;

                String proxy = "http://127.0.0.1:" + port + "/stream?u=" + encode(streamUrl) + "&r=" + encode(referer);
                JSONObject source = new JSONObject();
                String dubName = languageName(item.optString("__dub", lang));
                source.put("name", "Hindi".equals(dubName) ? "Hindi Dub" : dubName);
                source.put("language", item.optString("__dub", lang));
                source.put("url", proxy);
                source.put("type", "hls");
                source.put("format", "mp4");
                String resolution = stream.optString("resolutions", null);
                if (resolution != null && !resolution.isEmpty()) source.put("quality", resolution + "p");
                long duration = stream.optLong("duration", 0);
                if (duration > 0) source.put("duration", duration);
                source.put("subject", item.optString("title", "").trim());
                sources.put(source);
            }
            if (sources.length() == 0) continue;

            JSONObject body = new JSONObject();
            body.put("sources", sources);
            writeJson(out, 200, body.toString());
            return;
        }

        String embed = "tv".equals(type)
                ? "https://embedmaster.link/tv/" + tmdbId + "/" + season + "/" + episode
                : "https://embedmaster.link/movie/" + tmdbId;
        JSONObject source = new JSONObject();
        source.put("name", "EmbedMaster");
        source.put("url", embed);
        source.put("type", "embed");
        JSONArray sources = new JSONArray();
        sources.put(source);
        JSONObject body = new JSONObject();
        body.put("sources", sources);
        writeJson(out, 200, body.toString());
    }

    private JSONObject tmdbDetails(String type, String id) {
        try {
            String url = SUPABASE_URL + "/functions/v1/tmdb?endpoint=/" + type + "/" + id
                    + "&append_to_response=external_ids&language=en-US";
            Request request = new Request.Builder()
                    .url(url)
                    .header("Accept", "application/json")
                    .header("apikey", SUPABASE_ANON_KEY)
                    .header("Authorization", "Bearer " + SUPABASE_ANON_KEY)
                    .build();
            try (Response response = CLIENT.newCall(request).execute()) {
                ResponseBody body = response.body();
                if (!response.isSuccessful() || body == null) return null;
                return new JSONObject(body.string());
            }
        } catch (Exception failed) {
            return null;
        }
    }

    /** MovieBox's guest token, kept for a while: asking for it on every film added a round trip to each. */
    private static volatile String cachedToken;
    private static volatile long cachedTokenAt;
    private static final long TOKEN_FOR_MS = 20 * 60_000L;

    private String guestToken() {
        String kept = cachedToken;
        if (kept != null && System.currentTimeMillis() - cachedTokenAt < TOKEN_FOR_MS) return kept;
        String fresh = fetchGuestToken();
        if (fresh != null) {
            cachedToken = fresh;
            cachedTokenAt = System.currentTimeMillis();
        }
        return fresh;
    }

    private String fetchGuestToken() {
        try {
            Request request = new Request.Builder()
                    .url(MOVIEBOX_API + "/home?host=" + MOVIEBOX_HOST)
                    .header("User-Agent", UA)
                    .header("Referer", "https://" + MOVIEBOX_HOST + "/")
                    .header("Origin", "https://" + MOVIEBOX_HOST)
                    .header("x-client-info", CLIENT_INFO)
                    .header("x-request-lang", "en")
                    .header("Accept", "application/json")
                    .build();
            try (Response response = CLIENT.newCall(request).execute()) {
                if (!response.isSuccessful()) return null;
                String raw = response.header("x-user");
                if (raw == null) return null;
                return new JSONObject(raw).optString("token", null);
            }
        } catch (Exception failed) {
            return null;
        }
    }

    private List<JSONObject> search(String keyword, String bearer) {
        List<JSONObject> out = new ArrayList<>();
        try {
            JSONObject body = new JSONObject();
            body.put("keyword", keyword);
            body.put("page", 1);
            body.put("perPage", 20);
            body.put("subjectType", 0);

            RequestBody requestBody = RequestBody.create(body.toString(), MediaType.parse("application/json"));
            Request request = new Request.Builder()
                    .url(MOVIEBOX_API + "/subject/search?host=" + MOVIEBOX_HOST)
                    .post(requestBody)
                    .header("User-Agent", UA)
                    .header("Referer", "https://" + MOVIEBOX_HOST + "/")
                    .header("Origin", "https://" + MOVIEBOX_HOST)
                    .header("x-client-info", CLIENT_INFO)
                    .header("x-request-lang", "en")
                    .header("Accept", "application/json")
                    .header("Authorization", "Bearer " + bearer)
                    .build();

            try (Response response = CLIENT.newCall(request).execute()) {
                ResponseBody responseBody = response.body();
                if (!response.isSuccessful() || responseBody == null) return out;
                JSONObject json = new JSONObject(responseBody.string());
                JSONArray items = json.optJSONObject("data") == null
                        ? null
                        : json.optJSONObject("data").optJSONArray("items");
                if (items == null) return out;
                for (int i = 0; i < items.length(); i++) {
                    JSONObject item = items.optJSONObject(i);
                    if (item != null) out.add(item);
                }
            }
        } catch (Exception ignored) {
            // An empty list is the honest answer.
        }
        return out;
    }

    private JSONObject playCheck(String subjectId, String detailPath, int se, int ep, String bearer) {
        try {
            String domain = "https://mzfi.me";
            Request domainRequest = new Request.Builder()
                    .url(MOVIEBOX_API + "/media-player/get-domain?host=" + MOVIEBOX_HOST)
                    .header("User-Agent", UA)
                    .header("Referer", "https://" + MOVIEBOX_HOST + "/")
                    .header("Origin", "https://" + MOVIEBOX_HOST)
                    .header("x-client-info", CLIENT_INFO)
                    .header("x-request-lang", "en")
                    .header("Accept", "application/json")
                    .header("Authorization", "Bearer " + bearer)
                    .build();
            try (Response response = CLIENT.newCall(domainRequest).execute()) {
                ResponseBody body = response.body();
                if (response.isSuccessful() && body != null) {
                    JSONObject json = new JSONObject(body.string());
                    String value = json.optString("data", null);
                    if (value != null && !value.isEmpty()) domain = value;
                }
            }

            String referer = domain.replaceAll("/+$", "")
                    + "/spa/videoPlayPage/movies/" + detailPath
                    + "?id=" + subjectId
                    + "&type=/movie/detail&detailSe=" + se + "&detailEp=" + ep + "&lang=en";

            String url = MOVIEBOX_API + "/subject/play?subjectId=" + subjectId
                    + "&se=" + se + "&ep=" + ep
                    + "&detailPath=" + detailPath
                    + "&host=" + MOVIEBOX_HOST;
            Request request = new Request.Builder()
                    .url(url)
                    .header("User-Agent", UA)
                    .header("Accept", "application/json")
                    .header("x-client-info", CLIENT_INFO)
                    .header("Referer", referer)
                    .header("Authorization", "Bearer " + bearer)
                    .build();

            try (Response response = CLIENT.newCall(request).execute()) {
                ResponseBody body = response.body();
                if (!response.isSuccessful() || body == null) return null;
                JSONObject json = new JSONObject(body.string());
                JSONObject data = json.optJSONObject("data");
                if (data == null || !data.optBoolean("hasResource", false)) return null;

                JSONArray streams = data.optJSONArray("streams");
                if (streams == null || streams.length() == 0) return null;

                JSONArray out = new JSONArray();
                for (int i = 0; i < streams.length(); i++) {
                    JSONObject stream = streams.optJSONObject(i);
                    if (stream == null || stream.optString("url", "").isEmpty()) continue;
                    JSONObject one = new JSONObject();
                    one.put("url", stream.optString("url"));
                    one.put("resolutions", stream.optString("resolutions", ""));
                    one.put("duration", stream.optLong("duration", 0));
                    out.put(one);
                }
                if (out.length() == 0) return null;

                JSONObject result = new JSONObject();
                result.put("streams", out);
                result.put("referer", referer);
                return result;
            }
        } catch (Exception failed) {
            return null;
        }
    }

    // ---------------------------------------------------------------------
    // Matching, ported from the Supabase function
    // ---------------------------------------------------------------------

    private static String normalize(String value) {
        return value.toLowerCase(Locale.ROOT)
                .replaceAll("\\[[^\\]]*\\]", " ")
                .replaceAll("\\bs\\d+(\\s*-\\s*s\\d+)?\\b", " ")
                .replaceAll("[^a-z0-9]+", " ")
                .trim();
    }

    private static int[] seasonRange(String title) {
        java.util.regex.Matcher range = java.util.regex.Pattern
                .compile("\\bS(\\d+)\\s*-\\s*S(\\d+)\\b", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(title);
        if (range.find()) return new int[] { Integer.parseInt(range.group(1)), Integer.parseInt(range.group(2)) };
        java.util.regex.Matcher single = java.util.regex.Pattern
                .compile("\\bS(\\d+)\\b", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(title);
        if (single.find()) {
            int value = Integer.parseInt(single.group(1));
            return new int[] { value, value };
        }
        return null;
    }

    private static int yearOf(String value) {
        if (value == null) return 0;
        java.util.regex.Matcher match = java.util.regex.Pattern.compile("\\b(19|20)\\d{2}\\b").matcher(value);
        return match.find() ? Integer.parseInt(match.group(0)) : 0;
    }

    private static final String[][] DUBS = {
        { "hindi", "hi" }, { "english", "en" }, { "tamil", "ta" }, { "telugu", "te" }, { "malayalam", "ml" },
        { "kannada", "kn" }, { "bengali", "bn" }, { "bangla", "bn" }, { "marathi", "mr" }, { "punjabi", "pa" },
        { "gujarati", "gu" }, { "urdu", "ur" }, { "korean", "ko" }, { "japanese", "ja" }, { "chinese", "zh" },
        { "spanish", "es" }, { "french", "fr" }, { "indonesian", "id" }, { "arabic", "ar" },
    };

    /** The dub a title is, from the tag in its name; untagged, the film's own language. */
    static String dubOf(String title, String originalLanguage) {
        java.util.regex.Matcher tag = java.util.regex.Pattern.compile("\\[([^\\]]+)\\]").matcher(title);
        while (tag.find()) {
            String inside = tag.group(1).toLowerCase(Locale.ROOT);
            for (String[] dub : DUBS) if (inside.contains(dub[0])) return dub[1];
        }
        return originalLanguage == null || originalLanguage.isEmpty() ? null : originalLanguage;
    }

    private static String languageName(String code) {
        for (String[] dub : DUBS) {
            if (dub[1].equals(code)) return Character.toUpperCase(dub[0].charAt(0)) + dub[0].substring(1);
        }
        return "Hindi";
    }

    private static int score(JSONObject item, String title, String type, int season, int year, String lang) {
        String raw = item.optString("title", "");
        String wanted = normalize(title);
        String candidate = normalize(raw);
        if (wanted.isEmpty() || candidate.isEmpty()) return -1;

        int value;
        if (candidate.equals(wanted)) value = 100;
        else if (candidate.startsWith(wanted) || wanted.startsWith(candidate)) value = 60;
        else if (candidate.contains(wanted) || wanted.contains(candidate)) value = 30;
        else return -1;

        // A title tagged with the asked-for dub is that dub for certain; an untagged one only by its language.
        String wantedWord = null;
        for (String[] dub : DUBS) if (dub[1].equals(lang)) wantedWord = dub[0];
        if (wantedWord != null && raw.toLowerCase(Locale.ROOT).contains("[" + wantedWord)) value += 40;

        int itemYear = yearOf(item.optString("releaseDate", null));
        if (year > 0 && itemYear > 0) {
            int diff = Math.abs(year - itemYear);
            if ("tv".equals(type)) {
                if (diff <= 1) value += 20;
                else if (diff <= 10) value += 5;
                else value -= 20;
            } else if (diff <= 1) {
                value += 20;
            } else if (diff <= 3) {
                value += 5;
            } else {
                value -= 60;
            }
        }

        if ("tv".equals(type)) {
            int[] range = seasonRange(raw);
            if (range != null && season >= range[0] && season <= range[1]) value += 30;
            else if (range != null) value -= 20;
        }

        return value;
    }

    // ---------------------------------------------------------------------
    // Small helpers
    // ---------------------------------------------------------------------

    private static int parseInt(String value, int fallback) {
        try {
            return Integer.parseInt(value);
        } catch (Exception ignored) {
            return fallback;
        }
    }

    private static String firstNonEmpty(String... values) {
        for (String value : values) {
            if (value != null && !value.isEmpty()) return value;
        }
        return null;
    }

    private static String encode(String value) {
        try {
            return java.net.URLEncoder.encode(value == null ? "" : value, "UTF-8");
        } catch (Exception ignored) {
            return "";
        }
    }
}
