package chat.pingo.app;

import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentHashMap;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * PINGO TV downloads: a film or an episode kept in the app's own storage.
 *
 * <p>The file goes to the app's private files directory ({@code files/tv-downloads}),
 * not to the phone's gallery or Downloads folder: it takes the phone's storage,
 * but only PINGO can see or play it, and uninstalling PINGO removes it.
 *
 * <p>Each download is {@code <key>.part} while it comes in and {@code <key>.mp4}
 * once whole; next to it {@code <key>.json} keeps the address and Referer, so a
 * download stopped by a lost connection or a closed app picks up from the bytes
 * it already has ({@code Range}) instead of starting over.
 *
 * <p>Reached over the proxy's loopback HTTP ({@code /dl/*}, {@code /local}), the
 * same way the page already talks to it.
 */
final class MovieBoxDownloads {

    private static final String TAG = "MovieBoxDownloads";
    private static final int MAX_ATTEMPTS = 6;

    private final File dir;
    private final OkHttpClient client;
    private final String userAgent;

    /** What is coming in right now, by key. */
    private final ConcurrentHashMap<String, Job> jobs = new ConcurrentHashMap<>();

    private static final class Job {
        volatile long bytes;
        volatile long total;
        volatile String state = "downloading";
        volatile String error;
        volatile boolean cancelled;
    }

    MovieBoxDownloads(File dir, OkHttpClient client, String userAgent) {
        this.dir = dir;
        this.client = client;
        this.userAgent = userAgent;
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
    }

    /** Keys are made by the page ({@code movie:123}, {@code tv:1:2:3}, plus the dub); only safe characters reach the disk. */
    static String safe(String key) {
        if (key == null) return null;
        String clean = key.replaceAll("[^A-Za-z0-9_.-]", "_");
        return clean.isEmpty() || clean.length() > 120 ? null : clean;
    }

    File fileFor(String key) {
        return new File(dir, key + ".mp4");
    }

    private File partFor(String key) {
        return new File(dir, key + ".part");
    }

    /** A download from a playlist source: a folder of pieces and a playlist of its own. */
    File hlsDir(String key) {
        return new File(dir, key + ".hls");
    }

    private File metaFor(String key) {
        return new File(dir, key + ".json");
    }

    // ---------------------------------------------------------------------
    // Start, cancel, delete
    // ---------------------------------------------------------------------

    /** Starts (or resumes) a download. Already whole, or already coming in: nothing to do. */
    void start(String key, String url, String referer) {
        start(key, url, referer, false);
    }

    void start(String key, String url, String referer, boolean hls) {
        if (fileFor(key).exists() || new File(hlsDir(key), "index.m3u8").exists()) return;
        Job running = jobs.get(key);
        if (running != null && "downloading".equals(running.state) && !running.cancelled) return;
        jobs.remove(key);
        try {
            JSONObject meta = new JSONObject();
            meta.put("url", url);
            meta.put("referer", referer == null ? "" : referer);
            meta.put("hls", hls);
            write(metaFor(key), meta.toString());
        } catch (Exception ignored) {
            // The download still runs; it just cannot be resumed after the app closes.
        }
        Job job = new Job();
        job.bytes = hls ? sizeOf(hlsDir(key)) : partFor(key).length();
        jobs.put(key, job);
        Thread thread = new Thread(() -> {
            if (hls) runHls(key, url, referer, job);
            else run(key, url, referer, job);
        }, "pingo-tv-download");
        thread.setDaemon(true);
        thread.start();
    }

    /** Resumes one stopped earlier (app closed, connection lost), from its kept address. False if there is nothing to resume. */
    boolean resume(String key) {
        try {
            JSONObject meta = new JSONObject(read(metaFor(key)));
            start(key, meta.getString("url"), meta.optString("referer", ""), meta.optBoolean("hls", false));
            return true;
        } catch (Exception nothingKept) {
            return false;
        }
    }

    /**
     * Stops a download and removes what it had. The thread may be between
     * connecting and writing, so it also cleans up after itself when it sees
     * the stop (`run`); this side removes the files at once.
     */
    void cancel(String key) {
        Job job = jobs.remove(key);
        if (job != null) job.cancelled = true;
        //noinspection ResultOfMethodCallIgnored
        partFor(key).delete();
        //noinspection ResultOfMethodCallIgnored
        metaFor(key).delete();
        deleteTree(hlsDir(key));
    }

    /** Removes a download from the phone: the whole file, or whatever part of it there is. True when nothing is left. */
    boolean delete(String key) {
        cancel(key);
        File whole = fileFor(key);
        //noinspection ResultOfMethodCallIgnored
        whole.delete();
        deleteTree(hlsDir(key));
        return !whole.exists() && !partFor(key).exists() && !hlsDir(key).exists();
    }

    // ---------------------------------------------------------------------
    // The download itself
    // ---------------------------------------------------------------------

    private void run(String key, String url, String referer, Job job) {
        File part = partFor(key);
        int attempts = 0;
        while (!job.cancelled) {
            long have = part.length();
            Request.Builder builder = new Request.Builder().url(url).header("User-Agent", userAgent);
            if (referer != null && !referer.isEmpty()) builder.header("Referer", referer);
            if (have > 0) builder.header("Range", "bytes=" + have + "-");
            try (Response response = client.newCall(builder.build()).execute()) {
                int code = response.code();
                ResponseBody body = response.body();
                if (code == 416 && job.total > 0 && have >= job.total) break;
                if ((code != 200 && code != 206) || body == null) {
                    // The signed address expired (403) or the file is gone: the page has to ask for a fresh one.
                    throw new IOException("upstream " + code);
                }
                boolean append = code == 206 && have > 0;
                if (!append) have = 0;
                long length = body.contentLength();
                job.total = length > 0 ? have + length : job.total;
                job.bytes = have;
                // Stopped while connecting: do not create the file again.
                if (job.cancelled) break;
                try (InputStream in = body.byteStream(); FileOutputStream out = new FileOutputStream(part, append)) {
                    byte[] buffer = new byte[128 * 1024];
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        if (job.cancelled) break;
                        out.write(buffer, 0, read);
                        job.bytes += read;
                    }
                }
                if (job.total <= 0 || job.bytes >= job.total) break;
            } catch (IOException failed) {
                if (job.cancelled) break;
                attempts++;
                Log.w(TAG, key + " stopped (" + attempts + "): " + failed);
                job.error = String.valueOf(failed.getMessage());
                if (attempts >= MAX_ATTEMPTS) {
                    job.state = "failed";
                    job.error = failed.getMessage();
                    return;
                }
                sleep(Math.min(15_000, 1500L * attempts));
            }
        }
        if (job.cancelled) {
            // Whatever was written after the stop goes too.
            //noinspection ResultOfMethodCallIgnored
            part.delete();
            //noinspection ResultOfMethodCallIgnored
            metaFor(key).delete();
            return;
        }
        File whole = fileFor(key);
        if (part.renameTo(whole)) {
            //noinspection ResultOfMethodCallIgnored
            metaFor(key).delete();
            jobs.remove(key);
        } else {
            job.state = "failed";
            job.error = "could not keep the file";
        }
    }

    // ---------------------------------------------------------------------
    // Status, for the page
    // ---------------------------------------------------------------------

    /**
     * Every download the phone has: whole ones, ones coming in, and ones that
     * stopped (with what they have). The page keeps the titles and posters;
     * this is only what is on the disk.
     */
    String status() {
        JSONArray list = new JSONArray();
        File[] files = dir.listFiles();
        java.util.Set<String> seen = new java.util.HashSet<>();
        try {
            for (java.util.Map.Entry<String, Job> entry : jobs.entrySet()) {
                Job job = entry.getValue();
                if (job.cancelled) continue;
                seen.add(entry.getKey());
                list.put(new JSONObject()
                        .put("key", entry.getKey())
                        .put("state", job.state)
                        .put("bytes", job.bytes)
                        .put("total", job.total)
                        .put("error", job.error == null ? "" : job.error));
            }
            if (files != null) {
                for (File file : files) {
                    String name = file.getName();
                    if (name.endsWith(".mp4")) {
                        String key = name.substring(0, name.length() - 4);
                        if (!seen.add(key)) continue;
                        list.put(new JSONObject().put("key", key).put("state", "done").put("bytes", file.length()).put("total", file.length()));
                    } else if (name.endsWith(".hls") && file.isDirectory()) {
                        String key = name.substring(0, name.length() - 4);
                        if (!seen.add(key)) continue;
                        long size = sizeOf(file);
                        boolean whole = new File(file, "index.m3u8").exists();
                        list.put(new JSONObject().put("key", key).put("state", whole ? "done" : "paused").put("bytes", size).put("total", whole ? size : 0).put("format", "hls"));
                    } else if (name.endsWith(".part")) {
                        String key = name.substring(0, name.length() - 5);
                        if (!seen.add(key)) continue;
                        list.put(new JSONObject().put("key", key).put("state", "paused").put("bytes", file.length()).put("total", 0));
                    }
                }
            }
            JSONObject out = new JSONObject();
            out.put("downloads", list);
            out.put("free", dir.getUsableSpace());
            return out.toString();
        } catch (Exception failed) {
            return "{\"downloads\":[]}";
        }
    }

    // ---------------------------------------------------------------------
    // Playlist sources (HLS): every piece, then a playlist of its own
    // ---------------------------------------------------------------------

    private static final java.util.regex.Pattern URI_ATTR = java.util.regex.Pattern.compile("URI=\"([^\"]+)\"");

    private String fetchText(String url, String referer) throws IOException {
        Request.Builder builder = new Request.Builder().url(url).header("User-Agent", userAgent);
        if (referer != null && !referer.isEmpty()) builder.header("Referer", referer);
        try (Response response = client.newCall(builder.build()).execute()) {
            ResponseBody body = response.body();
            if (!response.isSuccessful() || body == null) throw new IOException("playlist " + response.code());
            return body.string();
        }
    }

    /** One piece to disk, written to a temporary name first so a half piece never counts as whole. */
    private long fetchTo(String url, String referer, File target, Job job) throws IOException {
        if (target.exists() && target.length() > 0) return 0;
        Request.Builder builder = new Request.Builder().url(url).header("User-Agent", userAgent);
        if (referer != null && !referer.isEmpty()) builder.header("Referer", referer);
        File temp = new File(target.getPath() + ".tmp");
        long got = 0;
        try (Response response = client.newCall(builder.build()).execute()) {
            ResponseBody body = response.body();
            if (!response.isSuccessful() || body == null) throw new IOException("piece " + response.code());
            try (InputStream in = body.byteStream(); FileOutputStream out = new FileOutputStream(temp)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (job.cancelled) throw new IOException("cancelled");
                    out.write(buffer, 0, read);
                    got += read;
                    job.bytes += read;
                }
            }
        }
        if (!temp.renameTo(target)) throw new IOException("could not keep a piece");
        return got;
    }

    private static String resolve(String base, String ref) {
        okhttp3.HttpUrl url = okhttp3.HttpUrl.parse(base);
        okhttp3.HttpUrl out = url == null ? null : url.resolve(ref.trim());
        return out == null ? ref.trim() : out.toString();
    }

    private void runHls(String key, String url, String referer, Job job) {
        File folder = hlsDir(key);
        //noinspection ResultOfMethodCallIgnored
        folder.mkdirs();
        try {
            // A master playlist lists qualities: the best one is kept.
            String playlistUrl = url;
            String text = fetchText(playlistUrl, referer);
            if (text.contains("#EXT-X-STREAM-INF")) {
                String[] lines = text.split("\n");
                long best = -1;
                String chosen = null;
                for (int i = 0; i < lines.length; i++) {
                    String line = lines[i].trim();
                    if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
                    java.util.regex.Matcher bw = java.util.regex.Pattern.compile("BANDWIDTH=(\\d+)").matcher(line);
                    long bandwidth = bw.find() ? Long.parseLong(bw.group(1)) : 0;
                    for (int j = i + 1; j < lines.length; j++) {
                        String next = lines[j].trim();
                        if (next.isEmpty() || next.startsWith("#")) continue;
                        if (bandwidth > best) {
                            best = bandwidth;
                            chosen = resolve(playlistUrl, next);
                        }
                        break;
                    }
                }
                if (chosen == null) throw new IOException("no quality in the playlist");
                playlistUrl = chosen;
                text = fetchText(playlistUrl, referer);
            }
            if (text.contains("#EXT-X-BYTERANGE")) throw new IOException("this source cannot be kept");

            // The pieces, the keys and the start piece, each with the name it gets on the phone.
            java.util.List<String[]> fetches = new java.util.ArrayList<>();
            StringBuilder local = new StringBuilder();
            int pieces = 0;
            int extras = 0;
            for (String raw : text.split("\n")) {
                String line = raw.trim();
                if (line.isEmpty()) continue;
                if (line.startsWith("#EXT-X-KEY") || line.startsWith("#EXT-X-MAP")) {
                    java.util.regex.Matcher m = URI_ATTR.matcher(line);
                    if (m.find()) {
                        String name = (line.startsWith("#EXT-X-KEY") ? "key" : "init") + (extras++) + ".bin";
                        fetches.add(new String[] {resolve(playlistUrl, m.group(1)), name});
                        line = line.substring(0, m.start(1)) + name + line.substring(m.end(1));
                    }
                    local.append(line).append('\n');
                } else if (line.startsWith("#")) {
                    local.append(line).append('\n');
                } else {
                    String name = "s" + (pieces++) + ".ts";
                    fetches.add(new String[] {resolve(playlistUrl, line), name});
                    local.append(name).append('\n');
                }
            }
            if (pieces == 0) throw new IOException("empty playlist");

            // Four at a time; a piece that fails is tried again, the whole download gives up after many failures.
            final java.util.concurrent.atomic.AtomicInteger next = new java.util.concurrent.atomic.AtomicInteger();
            final java.util.concurrent.atomic.AtomicInteger done = new java.util.concurrent.atomic.AtomicInteger();
            final java.util.concurrent.atomic.AtomicInteger failures = new java.util.concurrent.atomic.AtomicInteger();
            final int count = fetches.size();
            final String ref = referer;
            Thread[] workers = new Thread[4];
            for (int w = 0; w < workers.length; w++) {
                workers[w] = new Thread(() -> {
                    for (int i = next.getAndIncrement(); i < count && !job.cancelled && failures.get() < 1000; i = next.getAndIncrement()) {
                        String[] f = fetches.get(i);
                        for (int attempt = 0; ; attempt++) {
                            try {
                                fetchTo(f[0], ref, new File(folder, f[1]), job);
                                break;
                            } catch (IOException failed) {
                                if (job.cancelled || failures.incrementAndGet() > 40 || attempt >= 5) {
                                    job.error = String.valueOf(failed.getMessage());
                                    failures.set(1000);
                                    return;
                                }
                                sleep(1000L * (attempt + 1));
                            }
                        }
                        int finished = done.incrementAndGet();
                        // The size is only known at the end: until then, what came in so far, spread over every piece.
                        job.total = Math.max(job.bytes, job.bytes * count / Math.max(1, finished));
                    }
                }, "pingo-tv-download-piece");
                workers[w].start();
            }
            for (Thread worker : workers) worker.join();
            if (job.cancelled) {
                deleteTree(folder);
                metaFor(key).delete();
                return;
            }
            if (done.get() < count) {
                job.state = "failed";
                if (job.error == null) job.error = "some pieces did not arrive";
                return;
            }
            write(new File(folder, "index.m3u8"), local.toString());
            //noinspection ResultOfMethodCallIgnored
            metaFor(key).delete();
            job.total = job.bytes = sizeOf(folder);
            jobs.remove(key);
        } catch (Exception failed) {
            if (job.cancelled) {
                deleteTree(folder);
                return;
            }
            Log.w(TAG, key + " playlist download stopped: " + failed);
            job.state = "failed";
            job.error = String.valueOf(failed.getMessage());
        }
    }

    /** Serves a kept playlist download: its playlist and pieces, under /hls/<key>/<name>. */
    void serveHls(OutputStream out, String key, String name) throws IOException {
        File file = name == null || !name.matches("[A-Za-z0-9_.]{1,40}") || name.contains("..") ? null : new File(hlsDir(key), name);
        if (file == null || !file.isFile() || name.endsWith(".tmp")) {
            out.write("HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.UTF_8));
            out.flush();
            return;
        }
        String type = name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : name.endsWith(".ts") ? "video/mp2t" : "application/octet-stream";
        String head = "HTTP/1.1 200 OK\r\nContent-Type: " + type + "\r\nContent-Length: " + file.length()
                + "\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        try (java.io.FileInputStream in = new java.io.FileInputStream(file)) {
            byte[] buffer = new byte[128 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
        }
        out.flush();
    }

    private static long sizeOf(File folder) {
        File[] files = folder.listFiles();
        long total = 0;
        if (files != null) for (File f : files) total += f.isDirectory() ? sizeOf(f) : f.length();
        return total;
    }

    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] inner = file.listFiles();
        if (inner != null) for (File f : inner) deleteTree(f);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    // ---------------------------------------------------------------------
    // Playing a kept file, with seeking
    // ---------------------------------------------------------------------

    /** Serves a whole download to the player, honouring {@code Range} so seeking works. */
    void serve(OutputStream out, String key, String range) throws IOException {
        File file = fileFor(key);
        if (!file.exists()) {
            String head = "HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            out.write(head.getBytes(StandardCharsets.UTF_8));
            out.flush();
            return;
        }
        long total = file.length();
        long start = 0;
        long end = total - 1;
        boolean partial = false;
        if (range != null && range.startsWith("bytes=")) {
            String spec = range.substring(6).split(",")[0].trim();
            int dash = spec.indexOf('-');
            try {
                if (dash == 0) {
                    start = Math.max(0, total - Long.parseLong(spec.substring(1)));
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
            String head = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + total
                    + "\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            out.write(head.getBytes(StandardCharsets.UTF_8));
            out.flush();
            return;
        }
        StringBuilder head = new StringBuilder();
        head.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
        head.append("Content-Type: video/mp4\r\n");
        head.append("Content-Length: ").append(end - start + 1).append("\r\n");
        if (partial) head.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(total).append("\r\n");
        head.append("Accept-Ranges: bytes\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Expose-Headers: content-length, content-range, accept-ranges\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(StandardCharsets.UTF_8));
        try (RandomAccessFile in = new RandomAccessFile(file, "r")) {
            in.seek(start);
            byte[] buffer = new byte[256 * 1024];
            long left = end - start + 1;
            while (left > 0) {
                int read = in.read(buffer, 0, (int) Math.min(buffer.length, left));
                if (read < 0) break;
                out.write(buffer, 0, read);
                left -= read;
            }
            out.flush();
        }
    }

    // ---------------------------------------------------------------------

    private static void write(File file, String text) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static String read(File file) throws IOException {
        try (RandomAccessFile in = new RandomAccessFile(file, "r")) {
            byte[] bytes = new byte[(int) in.length()];
            in.readFully(bytes);
            return new String(bytes, StandardCharsets.UTF_8);
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException stop) {
            Thread.currentThread().interrupt();
        }
    }
}
