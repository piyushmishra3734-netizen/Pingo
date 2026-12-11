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
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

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

        HttpURLConnection connection = (HttpURLConnection) new URL(target).openConnection();
        connection.setRequestProperty("User-Agent", UA);
        if (referer != null && !referer.isEmpty()) connection.setRequestProperty("Referer", referer);
        if (range != null && !range.isEmpty()) connection.setRequestProperty("Range", range);
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(30_000);

        int status = connection.getResponseCode();
        if (status >= 400) {
            writeJson(out, 502, "{\"error\":\"upstream " + status + "\"}");
            connection.disconnect();
            return;
        }

        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
        copyHeader(connection, head, "Content-Type");
        copyHeader(connection, head, "Content-Length");
        copyHeader(connection, head, "Content-Range");
        copyHeader(connection, head, "Accept-Ranges");
        copyHeader(connection, head, "ETag");
        copyHeader(connection, head, "Last-Modified");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(StandardCharsets.UTF_8));

        try (InputStream body = connection.getInputStream()) {
            byte[] chunk = new byte[64 * 1024];
            int read;
            while ((read = body.read(chunk)) != -1) {
                out.write(chunk, 0, read);
                out.flush();
            }
        } finally {
            connection.disconnect();
        }
    }

    private static void copyHeader(HttpURLConnection connection, StringBuilder head, String name) {
        String value = connection.getHeaderField(name);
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

        List<JSONObject> ranked = new ArrayList<>();
        for (JSONObject item : search(title, bearer)) {
            if (item.optInt("subjectType", 0) != wantedType) continue;
            String subjectId = item.optString("subjectId", null);
            String detailPath = item.optString("detailPath", null);
            if (subjectId == null || detailPath == null) continue;
            int score = score(item, title, type, season, year);
            if (score < 50) continue;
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

            String streamUrl = check.optString("url", null);
            String referer = check.optString("referer", null);
            if (streamUrl == null) continue;

            String proxy = "http://127.0.0.1:" + port + "/stream?u=" + encode(streamUrl) + "&r=" + encode(referer);
            JSONObject source = new JSONObject();
            source.put("name", "Hindi Dub");
            source.put("url", proxy);
            source.put("type", "hls");
            source.put("format", "mp4");
            String resolution = check.optString("resolutions", null);
            if (resolution != null && !resolution.isEmpty()) source.put("quality", resolution + "p");
            long duration = check.optLong("duration", 0);
            if (duration > 0) source.put("duration", duration);
            source.put("subject", item.optString("title", "").trim());

            JSONArray sources = new JSONArray();
            sources.put(source);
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
            HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("apikey", SUPABASE_ANON_KEY);
            connection.setRequestProperty("Authorization", "Bearer " + SUPABASE_ANON_KEY);
            connection.setConnectTimeout(12_000);
            connection.setReadTimeout(12_000);
            if (connection.getResponseCode() != 200) return null;
            return new JSONObject(readAll(connection.getInputStream()));
        } catch (Exception failed) {
            return null;
        }
    }

    private String guestToken() {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(MOVIEBOX_API + "/home?host=" + MOVIEBOX_HOST).openConnection();
            connection.setRequestProperty("User-Agent", UA);
            connection.setRequestProperty("Referer", "https://" + MOVIEBOX_HOST + "/");
            connection.setRequestProperty("Origin", "https://" + MOVIEBOX_HOST);
            connection.setRequestProperty("x-client-info", CLIENT_INFO);
            connection.setRequestProperty("x-request-lang", "en");
            connection.setRequestProperty("Accept", "application/json");
            connection.setConnectTimeout(12_000);
            connection.setReadTimeout(12_000);
            if (connection.getResponseCode() != 200) return null;
            String raw = connection.getHeaderField("x-user");
            if (raw == null) return null;
            return new JSONObject(raw).optString("token", null);
        } catch (Exception failed) {
            return null;
        }
    }

    private List<JSONObject> search(String keyword, String bearer) {
        List<JSONObject> out = new ArrayList<>();
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(MOVIEBOX_API + "/subject/search?host=" + MOVIEBOX_HOST).openConnection();
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("User-Agent", UA);
            connection.setRequestProperty("Referer", "https://" + MOVIEBOX_HOST + "/");
            connection.setRequestProperty("Origin", "https://" + MOVIEBOX_HOST);
            connection.setRequestProperty("x-client-info", CLIENT_INFO);
            connection.setRequestProperty("x-request-lang", "en");
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Authorization", "Bearer " + bearer);
            connection.setConnectTimeout(12_000);
            connection.setReadTimeout(12_000);

            JSONObject body = new JSONObject();
            body.put("keyword", keyword);
            body.put("page", 1);
            body.put("perPage", 20);
            body.put("subjectType", 0);
            try (OutputStream request = connection.getOutputStream()) {
                request.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }

            if (connection.getResponseCode() != 200) return out;
            JSONObject json = new JSONObject(readAll(connection.getInputStream()));
            JSONArray items = json.optJSONObject("data") == null
                    ? null
                    : json.optJSONObject("data").optJSONArray("items");
            if (items == null) return out;
            for (int i = 0; i < items.length(); i++) {
                JSONObject item = items.optJSONObject(i);
                if (item != null) out.add(item);
            }
        } catch (Exception ignored) {
            // An empty list is the honest answer.
        }
        return out;
    }

    private JSONObject playCheck(String subjectId, String detailPath, int se, int ep, String bearer) {
        try {
            String domain = "https://mzfi.me";
            HttpURLConnection domainConnection = (HttpURLConnection) new URL(MOVIEBOX_API + "/media-player/get-domain?host=" + MOVIEBOX_HOST).openConnection();
            domainConnection.setRequestProperty("User-Agent", UA);
            domainConnection.setRequestProperty("Referer", "https://" + MOVIEBOX_HOST + "/");
            domainConnection.setRequestProperty("Origin", "https://" + MOVIEBOX_HOST);
            domainConnection.setRequestProperty("x-client-info", CLIENT_INFO);
            domainConnection.setRequestProperty("x-request-lang", "en");
            domainConnection.setRequestProperty("Accept", "application/json");
            domainConnection.setRequestProperty("Authorization", "Bearer " + bearer);
            domainConnection.setConnectTimeout(10_000);
            domainConnection.setReadTimeout(10_000);
            if (domainConnection.getResponseCode() == 200) {
                JSONObject json = new JSONObject(readAll(domainConnection.getInputStream()));
                String value = json.optString("data", null);
                if (value != null && !value.isEmpty()) domain = value;
            }

            String referer = domain.replaceAll("/+$", "")
                    + "/spa/videoPlayPage/movies/" + detailPath
                    + "?id=" + subjectId
                    + "&type=/movie/detail&detailSe=" + se + "&detailEp=" + ep + "&lang=en";

            String url = MOVIEBOX_API + "/subject/play?subjectId=" + subjectId
                    + "&se=" + se + "&ep=" + ep
                    + "&detailPath=" + detailPath
                    + "&host=" + MOVIEBOX_HOST;
            HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setRequestProperty("User-Agent", UA);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("x-client-info", CLIENT_INFO);
            connection.setRequestProperty("Referer", referer);
            connection.setRequestProperty("Authorization", "Bearer " + bearer);
            connection.setConnectTimeout(12_000);
            connection.setReadTimeout(12_000);
            if (connection.getResponseCode() != 200) return null;

            JSONObject json = new JSONObject(readAll(connection.getInputStream()));
            JSONObject data = json.optJSONObject("data");
            if (data == null || !data.optBoolean("hasResource", false)) return null;

            JSONArray streams = data.optJSONArray("streams");
            if (streams == null || streams.length() == 0) return null;

            JSONObject best = null;
            int bestResolution = -1;
            for (int i = 0; i < streams.length(); i++) {
                JSONObject stream = streams.optJSONObject(i);
                if (stream == null || stream.optString("url", "").isEmpty()) continue;
                int resolution = parseInt(stream.optString("resolutions", "0"), 0);
                if (resolution > bestResolution) {
                    bestResolution = resolution;
                    best = stream;
                }
            }
            if (best == null) return null;

            JSONObject result = new JSONObject();
            result.put("url", best.optString("url"));
            result.put("referer", referer);
            result.put("resolutions", best.optString("resolutions", ""));
            result.put("duration", best.optLong("duration", 0));
            return result;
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

    private static int score(JSONObject item, String title, String type, int season, int year) {
        String raw = item.optString("title", "");
        String wanted = normalize(title);
        String candidate = normalize(raw);
        if (wanted.isEmpty() || candidate.isEmpty()) return -1;

        int value;
        if (candidate.equals(wanted)) value = 100;
        else if (candidate.startsWith(wanted) || wanted.startsWith(candidate)) value = 60;
        else if (candidate.contains(wanted) || wanted.contains(candidate)) value = 30;
        else return -1;

        if (raw.toLowerCase(Locale.ROOT).contains("hindi")) value += 40;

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

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int read;
        while ((read = in.read(chunk)) != -1) buffer.write(chunk, 0, read);
        return buffer.toString(StandardCharsets.UTF_8.name());
    }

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
