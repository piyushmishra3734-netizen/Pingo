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
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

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
 *       {@code /stream}, which fetches it with the Referer the CDN demands.
 *       The film is fetched ahead of the player over four connections into the
 *       app's cache ({@link MovieBoxReadAhead}): as far as the line allows, up
 *       to ~320 MB ahead on Wi-Fi and ~96 MB on mobile data.</li>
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
    private static final String SUPABASE_URL = "https://acuaktbumqtvriqadfcu.supabase.co";
    private static final String SUPABASE_ANON_KEY =
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFjdWFrdGJ1bXF0dnJpcWFkZmN1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTczNzAwMTYsImV4cCI6MjExMjk0NjAxNn0.K1rVgkunkS9hHEzHXV_qlMm9OdiBKG373DQwxJeSgm8";

    /*
     * DNS-over-HTTPS, because Jio and similar carriers answer the CDN's
     * hostname with a block page.
     *
     * The lookup goes to Cloudflare (1.1.1.1) and Google (8.8.8.8) by literal
     * IP, so it needs no DNS of its own and cannot be blocked by the same
     * resolver that is blocking the CDN. OkHttp keeps the real hostname for the
     * Host header and SNI, so the CDN still sees the name it expects.
     */
    private static final OkHttpClient SYSTEM_CLIENT = new OkHttpClient.Builder()
            .connectTimeout(3, java.util.concurrent.TimeUnit.SECONDS)
            .readTimeout(3, java.util.concurrent.TimeUnit.SECONDS)
            .callTimeout(4, java.util.concurrent.TimeUnit.SECONDS)
            .build();

    /*
     * Answers kept for ten minutes. OkHttp asks the resolver for every new
     * connection, and the read-ahead opens new connections all the time; asked
     * over the network each time, a slow answer from 1.1.1.1 on Jio (up to ten
     * seconds, twenty with the fallback) held up the film's start and every
     * piece behind it. An answer past its ten minutes is still used if asking
     * again fails.
     */
    private static final long DNS_KEEP_MS = 10 * 60_000L;
    private static final java.util.concurrent.ConcurrentHashMap<String, List<InetAddress>> DNS_ANSWERS = new java.util.concurrent.ConcurrentHashMap<>();
    private static final java.util.concurrent.ConcurrentHashMap<String, Long> DNS_AT = new java.util.concurrent.ConcurrentHashMap<>();
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .dns(MovieBoxProxyPlugin::dohLookup)
            .build();

    private static List<InetAddress> dohLookup(String hostname) throws UnknownHostException {
        List<InetAddress> kept = DNS_ANSWERS.get(hostname);
        Long at = DNS_AT.get(hostname);
        if (kept != null && at != null && System.currentTimeMillis() - at < DNS_KEEP_MS) return kept;
        synchronized (DNS_ANSWERS) {
            // Several connections asking at once: one asks, the rest take its answer.
            kept = DNS_ANSWERS.get(hostname);
            at = DNS_AT.get(hostname);
            if (kept != null && at != null && System.currentTimeMillis() - at < DNS_KEEP_MS) return kept;
            try {
                List<InetAddress> fresh = askDoh(hostname);
                DNS_ANSWERS.put(hostname, fresh);
                DNS_AT.put(hostname, System.currentTimeMillis());
                return fresh;
            } catch (UnknownHostException failed) {
                if (kept != null) return kept;
                throw failed;
            }
        }
    }

    private static List<InetAddress> askDoh(String hostname) throws UnknownHostException {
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
            ret.put("warm", true);
            call.resolve(ret);
            return;
        }
        try {
            // Pieces of a film left by a run that was killed before it could tidy up.
            // Here and not in the background, so it cannot race the first film's own folder.
            MovieBoxReadAhead.deleteTree(filmRoot());

            server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            port = server.getLocalPort();
            acceptThread = new Thread(this::acceptLoop, "pingo-moviebox");
            acceptThread.setDaemon(true);
            acceptThread.start();

            // Warm it: the DNS answer and MovieBox's guest token are fetched now, while PINGO TV opens,
            // so the first film does not wait for them.
            Thread warm = new Thread(() -> {
                // The addresses first (see DNS_ANSWERS): a cold lookup on Jio is what made the first film of a run fail.
                for (String host : new String[] {"h5-api.aoneroom.com", SUPABASE_URL.substring(8), "bcdnxw.hakunaymatata.com"}) {
                    try {
                        dohLookup(host);
                    } catch (Exception ignored) {
                        // Asked again when it is needed.
                    }
                }
                guestToken();
            }, "pingo-moviebox-warm");
            warm.setDaemon(true);
            warm.start();

            JSObject ret = new JSObject();
            ret.put("port", port);
            ret.put("warm", true);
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
        closeFilm();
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
                writeJson(out, 200, "{\"ok\":true,\"source\":true,\"fx\":true}");
                return;
            }
            if ("/fx".equals(path)) {
                proxyFrameXtv(out, query.get("u"), headers.get("range"));
                return;
            }
            if ("/warm".equals(path)) {
                warm(out, query.get("u"), query.get("r"));
                return;
            }
            if (path.startsWith("/dl/")) {
                download(out, path, query);
                return;
            }
            if (path.startsWith("/hls/")) {
                // /hls/<key>/<name>: a kept playlist download, for the player.
                String[] hlsPath = path.substring(5).split("/", 2);
                String key = MovieBoxDownloads.safe(hlsPath[0]);
                if (key == null || hlsPath.length < 2) {
                    writeJson(out, 404, "{\"error\":\"not found\"}");
                    return;
                }
                downloads().serveHls(out, key, hlsPath[1]);
                return;
            }
            if ("/local".equals(path)) {
                String key = MovieBoxDownloads.safe(query.get("k"));
                if (key == null) {
                    writeJson(out, 400, "{\"error\":\"k is required\"}");
                    return;
                }
                downloads().serve(out, key, headers.get("range"));
                return;
            }
            if ("/sub".equals(path)) {
                subtitle(out, query.get("u"));
                return;
            }
            if ("/debug".equals(path)) {
                MovieBoxReadAhead now = film;
                writeJson(out, 200, now == null ? "{}" : now.stats());
                return;
            }
            if ("/stream".equals(path)) {
                // `direct=1`: copied straight through, no read-ahead (for measuring one against the other).
                String u = query.get("u") == null ? "" : query.get("u");
                boolean once = "1".equals(query.get("direct")) && straight.add(u);
                try {
                    proxyStream(out, query.get("u"), query.get("r"), headers.get("range"));
                } finally {
                    if (once) straight.remove(u);
                }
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

    /*
     * The film being played, fetched ahead over several connections
     * (MovieBoxReadAhead). One at a time: a new film closes the last one and
     * frees its cache. The mini window and the full page ask for the same
     * address, so handing over between them finds the pieces already here.
     */
    private MovieBoxReadAhead film;
    /** Addresses that did not answer byte ranges: copied straight through, not asked again. */
    private final java.util.Set<String> straight = Collections.synchronizedSet(new java.util.HashSet<>());
    private int filmCount = 0;

    /** How far ahead to fetch: generous on Wi-Fi, careful on mobile data, and never more than a quarter of the free space. */
    private long aheadBudget() {
        long want = 96L * 1024 * 1024;
        try {
            android.net.ConnectivityManager cm =
                    (android.net.ConnectivityManager) getContext().getSystemService(android.content.Context.CONNECTIVITY_SERVICE);
            if (cm != null && !cm.isActiveNetworkMetered()) want = 320L * 1024 * 1024;
        } catch (Exception ignored) {
            // Unknown network: the careful budget.
        }
        long free = getContext().getCacheDir().getUsableSpace();
        return Math.max(8L * 1024 * 1024, Math.min(want, free / 4));
    }

    private File filmRoot() {
        return new File(getContext().getCacheDir(), "moviebox-ahead");
    }

    /** The read-ahead for this address, opened if it is new; null where the server cannot do ranges. */
    private synchronized MovieBoxReadAhead filmFor(String target, String referer, boolean warmOnly) {
        if (straight.contains(target)) return null;
        if (film != null && film.url.equals(target)) return film;
        // A page opened while a film plays: the film keeps its read-ahead; the page simply gets no head start.
        if (warmOnly && film != null && film.playingNow()) return null;
        if (film != null) film.close();
        film = null;
        try {
            File dir = new File(filmRoot(), Integer.toString(++filmCount));
            film = MovieBoxReadAhead.open(CLIENT, target, referer, UA, dir, this::aheadBudget);
            return film;
        } catch (MovieBoxReadAhead.NotRangeable notRangeable) {
            Log.i(TAG, "copied straight through: " + notRangeable.getMessage());
            straight.add(target);
            return null;
        } catch (IOException failed) {
            Log.w(TAG, "read-ahead did not open, copying straight through", failed);
            return null;
        }
    }

    /**
     * A film's page opened: its first pieces are fetched now, so the play button
     * finds them on the phone. Answers at once; the fetching carries on behind.
     */
    private void warm(OutputStream out, String target, String referer) throws IOException {
        if (target == null || !target.matches("^https://[a-z0-9.-]+\\.(hakunaymatata\\.com|aoneroom\\.com|moviebox\\.ph|mzfi\\.me)/.*")) {
            writeJson(out, 403, "{\"error\":\"host not allowed\"}");
            return;
        }
        writeEmpty(out, 204);
        filmFor(target, referer, true);
    }

    private synchronized void closeFilm() {
        if (film != null) film.close();
        film = null;
    }

    private void proxyStream(OutputStream out, String target, String referer, String range) throws IOException {
        if (target == null || !target.matches("^https://[a-z0-9.-]+\\.(hakunaymatata\\.com|aoneroom\\.com|moviebox\\.ph|mzfi\\.me)/.*")) {
            writeJson(out, 403, "{\"error\":\"host not allowed\"}");
            return;
        }

        MovieBoxReadAhead ahead = filmFor(target, referer, false);
        if (ahead != null) {
            serveAhead(out, ahead, range);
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

    /*
     * FrameXTV (/fx?u=…).
     *
     * The same route the Cloudflare worker has, but on the phone itself: the
     * API, its playlists and its segments are fetched from here, so the film
     * never leaves the device and the worker is not in the path. The playlist
     * is rewritten so gated segments come back through this server too.
     */
    private static final String[] FX_HOSTS = {
            "api.framextv.tech",
            "api.framextv.fun",
            "api.framextv.xyz",
            "api.framextv.pro",
            "api.framextv.cc",
            "edge1.framextv.fun",
            "edge2.framextv.fun",
            "edge1.framextv.app",
            "edge2.framextv.app",
            "lola.hybrows.workers.dev",
    };

    private static boolean fxAllowed(String target) {
        try {
            URI uri = URI.create(target);
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            String host = uri.getHost();
            if (host == null) return false;
            boolean known = false;
            for (String allowed : FX_HOSTS) {
                if (allowed.equals(host)) {
                    known = true;
                    break;
                }
            }
            if (!known) return false;
            if (host.startsWith("api.")) {
                String path = uri.getPath();
                return path != null && path.startsWith("/api/");
            }
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static String fxProxyUrl(String origin, String target) {
        try {
            return origin + "/fx?u=" + URLEncoder.encode(target, "UTF-8").replace("+", "%20");
        } catch (Exception ignored) {
            return target;
        }
    }

    private static String rewriteFxUrl(String raw, String base, String origin) {
        try {
            URI resolved = URI.create(base).resolve(raw);
            String value = resolved.toString();
            return fxAllowed(value) ? fxProxyUrl(origin, value) : value;
        } catch (Exception ignored) {
            return raw;
        }
    }

    private static String rewriteFxPlaylist(String text, String base, String origin) {
        StringBuilder out = new StringBuilder();
        String[] lines = text.split("\n", -1);
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                out.append(line);
            } else if (trimmed.startsWith("#")) {
                Matcher matcher = Pattern.compile("URI=\"([^\"]+)\"").matcher(line);
                StringBuffer buffer = new StringBuffer();
                while (matcher.find()) {
                    String uri = matcher.group(1);
                    matcher.appendReplacement(buffer, Matcher.quoteReplacement("URI=\"" + rewriteFxUrl(uri, base, origin) + "\""));
                }
                matcher.appendTail(buffer);
                out.append(buffer);
            } else {
                out.append(rewriteFxUrl(trimmed, base, origin));
            }
            if (i < lines.length - 1) out.append('\n');
        }
        return out.toString();
    }

    private void writeText(OutputStream out, int status, String type, String text) throws IOException {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
        head.append("Content-Type: ").append(type).append("\r\n");
        head.append("Content-Length: ").append(bytes.length).append("\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(StandardCharsets.UTF_8));
        out.write(bytes);
        out.flush();
    }

    private void proxyFrameXtv(OutputStream out, String target, String range) throws IOException {
        if (target == null || !fxAllowed(target)) {
            writeJson(out, 403, "{\"error\":\"host not allowed\"}");
            return;
        }
        URI uri = URI.create(target);
        String host = uri.getHost();
        boolean newApi = "edge1.framextv.app".equals(host) || "edge2.framextv.app".equals(host);
        String inner = queryParam(uri.getRawQuery(), "url");
        boolean isPlaylist = (inner != null && inner.endsWith(".m3u8")) || target.endsWith(".m3u8");
        Request.Builder builder = new Request.Builder()
                .url(target)
                .header("User-Agent", UA)
                .header("Referer", newApi ? "https://framextv.app/" : "https://framextv.pro/")
                .header("sec-fetch-mode", "cors")
                .header("sec-fetch-site", "cross-site")
                .header("sec-fetch-dest", "empty");
        if (newApi && isPlaylist) builder.header("Origin", "https://framextv.app");
        if (range != null && !range.isEmpty()) builder.header("Range", range);

        try (Response response = CLIENT.newCall(builder.build()).execute()) {
            int status = response.code();
            if (status >= 400) {
                writeJson(out, 502, "{\"error\":\"upstream " + status + "\"}");
                return;
            }
            String type = response.header("Content-Type", "");
            String lower = type.toLowerCase(Locale.ROOT);
            boolean textual = lower.contains("mpegurl") || lower.contains("json") || lower.contains("text/plain") || lower.contains("text/vtt");
            if (textual) {
                ResponseBody body = response.body();
                String text = body == null ? "" : body.string();
                if (text.trim().startsWith("#EXTM3U")) {
                    String rewritten = rewriteFxPlaylist(text, target, "http://127.0.0.1:" + port);
                    writeText(out, 200, "application/vnd.apple.mpegurl", rewritten);
                    return;
                }
                if (lower.contains("json")) {
                    writeText(out, 200, "application/json", text);
                    return;
                }
                writeText(out, 200, type.isEmpty() ? "text/plain" : type, text);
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

    private static String queryParam(String rawQuery, String name) {
        if (rawQuery == null || rawQuery.isEmpty()) return null;
        for (String pair : rawQuery.split("&")) {
            int eq = pair.indexOf('=');
            if (eq < 0) continue;
            try {
                String key = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                if (name.equals(key)) return URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
            } catch (Exception ignored) {
                // A malformed pair is simply not a parameter.
            }
        }
        return null;
    }

    /** Answers a player's request from the read-ahead: the range it asked for, or the whole film. */
    private void serveAhead(OutputStream out, MovieBoxReadAhead ahead, String range) throws IOException {
        long total = ahead.total();
        long start = 0;
        long end = total - 1;
        boolean partial = false;
        if (range != null && range.startsWith("bytes=")) {
            String spec = range.substring(6).split(",")[0].trim();
            int dash = spec.indexOf('-');
            try {
                if (dash == 0) {
                    // "bytes=-500": the last 500 bytes.
                    long suffix = Long.parseLong(spec.substring(1));
                    start = Math.max(0, total - suffix);
                } else if (dash > 0) {
                    start = Long.parseLong(spec.substring(0, dash));
                    String tail = spec.substring(dash + 1);
                    if (!tail.isEmpty()) end = Math.min(end, Long.parseLong(tail));
                }
                partial = true;
            } catch (NumberFormatException malformed) {
                start = 0;
                end = total - 1;
            }
        }
        if (start >= total || start > end) {
            String head = "HTTP/1.1 416 Range Not Satisfiable\r\n"
                    + "Content-Range: bytes */" + total + "\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Content-Length: 0\r\n"
                    + "Connection: close\r\n\r\n";
            out.write(head.getBytes(StandardCharsets.UTF_8));
            out.flush();
            return;
        }

        StringBuilder head = new StringBuilder();
        head.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
        head.append("Content-Type: ").append(ahead.contentType()).append("\r\n");
        head.append("Content-Length: ").append(end - start + 1).append("\r\n");
        if (partial) head.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
        head.append("Accept-Ranges: bytes\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(StandardCharsets.UTF_8));
        ahead.serve(out, start, end);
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

        JSONObject details = null;
        for (int attempt = 0; attempt < 3 && details == null; attempt++) {
            if (attempt > 0) pause(400);
            details = tmdbDetails(type, tmdbId);
        }
        String title = firstNonEmpty(
                details == null ? null : details.optString("title", null),
                details == null ? null : details.optString("name", null),
                details == null ? null : details.optString("original_title", null),
                details == null ? null : details.optString("original_name", null));
        if (title == null || title.isEmpty()) {
            writeJson(out, 404, "{\"error\":\"title not found\"}");
            return;
        }

        String bearer = null;
        for (int attempt = 0; attempt < 3 && bearer == null; attempt++) {
            if (attempt > 0) pause(400);
            bearer = guestToken();
        }
        if (bearer == null) {
            writeJson(out, 502, "{\"error\":\"MovieBox is not answering\"}");
            return;
        }

        int year = yearOf(firstNonEmpty(
                details.optString("release_date", null),
                details.optString("first_air_date", null)));
        int wantedType = "tv".equals(type) ? 2 : 1;
        String originalLanguage = details.optString("original_language", "");

        /*
         * Every step is asked up to three times, and a step that did not answer
         * is never taken for "MovieBox does not have it". It used to be: the first
         * film after the app opened (cold connections, a slow lookup on Jio)
         * often timed out somewhere, came back as "nothing" and was handed the
         * fallback or another dub, and pressing back and trying again worked.
         * Now an unanswered MovieBox is reported as an error (502), and only a
         * real "no such film" gets the fallback.
         */
        /*
         * A dub picked in the player's Audio menu: that exact MovieBox title,
         * no search. MovieBox keeps every language as its own title with its
         * own files, so "changing the audio" is playing another title.
         */
        String pinId = query.get("dub");
        String pinPath = query.get("path");
        JSONObject pinned = null;
        if (pinId != null && pinId.matches("\\d{1,25}") && pinPath != null && pinPath.matches("[A-Za-z0-9_-]{1,160}")) {
            pinned = new JSONObject();
            pinned.put("subjectId", pinId);
            pinned.put("detailPath", pinPath);
            pinned.put("title", title);
            String code = query.get("dublang");
            pinned.put("__dub", code != null && code.matches("[a-z]{2,4}") ? code : lang);
        }
        List<JSONObject> found = pinned != null ? new ArrayList<>() : null;
        for (int attempt = 0; attempt < 3 && found == null; attempt++) {
            if (attempt > 0) pause(400);
            found = search(title, bearer);
        }
        if (found == null) {
            writeJson(out, 502, "{\"error\":\"MovieBox did not answer\"}");
            return;
        }
        List<JSONObject> ranked = new ArrayList<>();
        if (pinned != null) ranked.add(pinned);
        for (JSONObject item : found) {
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

        boolean unanswered = false;
        for (int i = 0; i < Math.min(4, ranked.size()); i++) {
            JSONObject item = ranked.get(i);
            JSONObject check = NO_ANSWER;
            for (int attempt = 0; attempt < 3 && check == NO_ANSWER; attempt++) {
                if (attempt > 0) pause(400);
                check = playCheck(
                        item.optString("subjectId"),
                        item.optString("detailPath"),
                        se,
                        ep,
                        bearer);
            }
            if (check == NO_ANSWER) unanswered = true;
            if (check == null || check == NO_ANSWER) continue;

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
                long size = stream.optLong("size", 0);
                if (size > 0) source.put("size", size);
                // The CDN address and Referer, for a download (the page hands them back to /dl/start).
                source.put("cdn", streamUrl);
                source.put("referer", referer);
                source.put("subject", item.optString("title", "").trim());
                sources.put(source);
            }
            if (sources.length() == 0) continue;

            JSONObject body = new JSONObject();
            body.put("sources", sources);
            // The other languages MovieBox has for this title, and its subtitles. Neither may hold up the film.
            try {
                body.put("dubs", dubsOf(item.optString("detailPath"), item.optString("subjectId"), bearer));
            } catch (Exception ignored) {
                // No Audio menu this time.
            }
            try {
                JSONObject first = streams.optJSONObject(0);
                body.put("captions", captionsOf(first == null ? "" : first.optString("id", ""), item.optString("subjectId"), item.optString("detailPath"), referer, bearer));
            } catch (Exception ignored) {
                // No subtitles this time.
            }
            writeJson(out, 200, body.toString());
            return;
        }

        if (unanswered) {
            writeJson(out, 502, "{\"error\":\"MovieBox did not answer\"}");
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

    private Request.Builder api(String url, String bearer) {
        return new Request.Builder()
                .url(url)
                .header("User-Agent", UA)
                .header("Referer", "https://" + MOVIEBOX_HOST + "/")
                .header("Origin", "https://" + MOVIEBOX_HOST)
                .header("x-client-info", CLIENT_INFO)
                .header("x-request-lang", "en")
                .header("Accept", "application/json")
                .header("Authorization", "Bearer " + bearer);
    }

    /**
     * The languages MovieBox has this title in, each its own title with its own
     * files: [{id, path, lang, name, current}]. Only real audio (type 0); the
     * "Arabic sub" kind are the same audio with burnt-in subtitles.
     */
    private JSONArray dubsOf(String detailPath, String currentId, String bearer) throws Exception {
        JSONArray out = new JSONArray();
        try (Response response = CLIENT.newCall(api(MOVIEBOX_API + "/detail?detailPath=" + detailPath + "&host=" + MOVIEBOX_HOST, bearer).build()).execute()) {
            ResponseBody body = response.body();
            if (!response.isSuccessful() || body == null) return out;
            JSONObject data = new JSONObject(body.string()).optJSONObject("data");
            JSONObject subject = data == null ? null : data.optJSONObject("subject");
            JSONArray dubs = subject == null ? null : subject.optJSONArray("dubs");
            if (dubs == null) return out;
            for (int i = 0; i < dubs.length(); i++) {
                JSONObject dub = dubs.optJSONObject(i);
                if (dub == null || dub.optInt("type", 0) != 0) continue;
                out.put(new JSONObject()
                        .put("id", dub.optString("subjectId"))
                        .put("path", dub.optString("detailPath"))
                        .put("lang", dub.optString("lanCode"))
                        .put("name", dub.optString("lanName"))
                        .put("current", dub.optString("subjectId").equals(currentId)));
            }
        }
        return out;
    }

    /** MovieBox's subtitle files for one stream, as addresses on this server (/sub turns SRT into WebVTT). */
    private JSONArray captionsOf(String streamId, String subjectId, String detailPath, String referer, String bearer) throws Exception {
        JSONArray out = new JSONArray();
        if (streamId.isEmpty()) return out;
        Request request = api(MOVIEBOX_API + "/subject/caption?format=MP4&id=" + streamId + "&subjectId=" + subjectId
                + "&detailPath=" + detailPath + "&host=" + MOVIEBOX_HOST, bearer).header("Referer", referer).build();
        try (Response response = CLIENT.newCall(request).execute()) {
            ResponseBody body = response.body();
            if (!response.isSuccessful() || body == null) return out;
            JSONObject data = new JSONObject(body.string()).optJSONObject("data");
            JSONArray captions = data == null ? null : data.optJSONArray("captions");
            if (captions == null) return out;
            for (int i = 0; i < captions.length(); i++) {
                JSONObject caption = captions.optJSONObject(i);
                if (caption == null || caption.optString("url", "").isEmpty()) continue;
                out.put(new JSONObject()
                        .put("label", caption.optString("lanName", caption.optString("lan")))
                        .put("lang", caption.optString("lan"))
                        .put("url", "http://127.0.0.1:" + port + "/sub?u=" + encode(caption.optString("url"))));
            }
        }
        return out;
    }

    private static final String ALLOWED = "^https://[a-z0-9.-]+\\.(hakunaymatata\\.com|aoneroom\\.com|moviebox\\.ph|mzfi\\.me)/.*";

    /** A subtitle file, fetched and turned from SRT into WebVTT (what a <track> plays). */
    private void subtitle(OutputStream out, String target) throws IOException {
        if (target == null || !target.matches(ALLOWED)) {
            writeJson(out, 403, "{\"error\":\"host not allowed\"}");
            return;
        }
        String text;
        try (Response response = CLIENT.newCall(new Request.Builder().url(target).header("User-Agent", UA).build()).execute()) {
            ResponseBody body = response.body();
            if (!response.isSuccessful() || body == null) {
                writeJson(out, 502, "{\"error\":\"subtitle did not load\"}");
                return;
            }
            text = body.string();
        }
        if (!text.trim().startsWith("WEBVTT")) {
            text = "WEBVTT\n\n" + text.replace("\r\n", "\n").replaceAll("(\\d{2}:\\d{2}:\\d{2}),(\\d{3})", "$1.$2");
        }
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 200 OK\r\nContent-Type: text/vtt; charset=utf-8\r\nContent-Length: " + bytes.length
                + "\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(bytes);
        out.flush();
    }

    /** One for the whole app: a download keeps going when the page reloads or the server moves to another port. */
    private static MovieBoxDownloads downloads;

    private MovieBoxDownloads downloads() {
        synchronized (MovieBoxProxyPlugin.class) {
            if (downloads == null) {
                // Its own HTTP/1.1 connections with time limits: on HTTP/2 a download shares one connection with playback, and a stall there held it at zero bytes.
                OkHttpClient client = CLIENT.newBuilder()
                        .protocols(java.util.Collections.singletonList(okhttp3.Protocol.HTTP_1_1))
                        .connectTimeout(10, java.util.concurrent.TimeUnit.SECONDS)
                        .readTimeout(20, java.util.concurrent.TimeUnit.SECONDS)
                        .build();
                downloads = new MovieBoxDownloads(new File(getContext().getApplicationContext().getFilesDir(), "tv-downloads"), client, UA);
            }
            return downloads;
        }
    }

    /** /dl/start, /dl/resume, /dl/cancel, /dl/delete, /dl/status: the page's downloads. */
    private void download(OutputStream out, String path, Map<String, String> query) throws IOException {
        MovieBoxDownloads dl = downloads();
        if ("/dl/status".equals(path)) {
            writeJson(out, 200, dl.status());
            return;
        }
        String key = MovieBoxDownloads.safe(query.get("k"));
        if (key == null) {
            writeJson(out, 400, "{\"error\":\"k is required\"}");
            return;
        }
        switch (path) {
            case "/dl/start": {
                String target = query.get("u");
                boolean hls = "1".equals(query.get("hls"));
                // MovieBox files come only from MovieBox's hosts; a playlist source may be any https host.
                if (target == null || !(hls ? target.startsWith("https://") : target.matches(ALLOWED))) {
                    writeJson(out, 403, "{\"error\":\"host not allowed\"}");
                    return;
                }
                dl.start(key, target, query.get("r"), hls);
                break;
            }
            case "/dl/resume":
                if (!dl.resume(key)) {
                    writeJson(out, 404, "{\"error\":\"nothing to resume\"}");
                    return;
                }
                break;
            case "/dl/cancel":
                dl.cancel(key);
                break;
            case "/dl/delete":
                dl.delete(key);
                break;
            default:
                writeJson(out, 404, "{\"error\":\"unknown\"}");
                return;
        }
        writeJson(out, 200, dl.status());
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
                if (!response.isSuccessful() || responseBody == null) return null;
                JSONObject json = new JSONObject(responseBody.string());
                JSONArray items = json.optJSONObject("data") == null
                        ? null
                        : json.optJSONObject("data").optJSONArray("items");
                if (items == null) return json.optJSONObject("data") == null ? null : out;
                for (int i = 0; i < items.length(); i++) {
                    JSONObject item = items.optJSONObject(i);
                    if (item != null) out.add(item);
                }
            }
        } catch (Exception unanswered) {
            // Not "nothing found": nothing heard. Asked again by the caller.
            return null;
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
                if (!response.isSuccessful() || body == null) return NO_ANSWER;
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
                    one.put("id", stream.optString("id", ""));
                    one.put("size", stream.optLong("size", 0));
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
            return NO_ANSWER;
        }
    }

    /** playCheck's "MovieBox did not answer", as against null, "it answered: no stream". */
    private static final JSONObject NO_ANSWER = new JSONObject();

    private static void pause(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException stop) {
            Thread.currentThread().interrupt();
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
