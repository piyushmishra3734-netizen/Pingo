package chat.pingo.app;

import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.BitSet;
import java.util.HashMap;
import java.util.Map;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * PINGO TV — one film, fetched ahead of the player over several connections.
 *
 * <p>The proxy used to copy the CDN's answer straight to the player over one
 * connection. A CDN often holds one connection to a fraction of what the line
 * can carry, and a {@code <video>} playing a plain MP4 buffers only a little
 * ahead on its own; together that was the spinner after a seek and on a weak
 * patch of network.
 *
 * <p>So the film is cut into {@link #CHUNK} pieces. {@link #WORKERS} threads
 * fetch the pieces ahead of where the player is reading, at the same time,
 * into the app's cache directory, up to a budget the caller sets (more on
 * Wi-Fi, less on mobile data). The player is served from those files; a piece
 * it asks for that is not there yet jumps the queue. Pieces far from where the
 * player is are deleted once the budget is full, and the whole directory goes
 * when the film changes or the proxy stops.
 *
 * <p>Only for a server that answers byte ranges with a total size (MovieBox's
 * CDN does). Anything else is copied straight through, as before.
 */
final class MovieBoxReadAhead {

    private static final String TAG = "MovieBoxReadAhead";

    /** 1 MiB: small enough that the first piece (which tells the film's size) costs a fraction of a second. */
    static final int CHUNK = 1024 * 1024;
    /** Connections at once. More than this and a CDN starts refusing; fewer leaves speed on the table. */
    private static final int WORKERS = 4;
    /** A piece that fails this many times is given up on; the player is then told the stream broke. */
    private static final int MAX_ATTEMPTS = 4;
    /** How long a reader waits for one piece before giving up on the request. */
    private static final long WAIT_MS = 45_000;
    /** A piece the player waits for that has been on its way this long is asked for again on another connection; the first to arrive wins. */
    private static final long HEDGE_MS = 2_500;

    /** How far ahead to fetch, in bytes; asked again every time, so leaving Wi-Fi takes effect at once. */
    interface Budget {
        long aheadBytes();
    }

    /** The server did not answer a byte range with a size: copy it straight through instead. */
    static final class NotRangeable extends IOException {
        NotRangeable(String why) {
            super(why);
        }
    }

    final String url;
    private final String referer;
    private final String userAgent;
    private final OkHttpClient client;
    private final File dir;
    private final Budget budget;

    private long total = -1;
    private String contentType = "video/mp4";

    private final Object lock = new Object();
    private final BitSet done = new BitSet();
    /** How many fetches of each piece are on their way (two when one was hedged). */
    private final Map<Integer, Integer> running = new HashMap<>();
    private final Map<Integer, Long> startedAt = new HashMap<>();
    /** Asked for by a reader and not here yet: fetched before anything else. */
    private final BitSet wanted = new BitSet();
    private final Map<Integer, Integer> attempts = new HashMap<>();
    /** The piece the player read last: the read-ahead runs from here. */
    private int playhead = 0;
    private volatile boolean closed = false;
    /**
     * Opened ahead of the play button (`/warm`): only the first few pieces are
     * fetched until the player really reads, so opening a film's page and
     * leaving costs a few megabytes, not the whole budget.
     */
    private volatile boolean engaged = false;
    /** When the player last read from this film, so a warm-up for another film does not take its place mid-play. */
    private volatile long lastServedAt = 0;
    private static final int WARM_CHUNKS = 4;
    private final java.util.concurrent.atomic.AtomicLong fetchedPieces = new java.util.concurrent.atomic.AtomicLong();
    private final java.util.concurrent.atomic.AtomicLong fetchMs = new java.util.concurrent.atomic.AtomicLong();
    private final java.util.concurrent.atomic.AtomicLong slowestMs = new java.util.concurrent.atomic.AtomicLong();
    private final java.util.concurrent.atomic.AtomicLong failures = new java.util.concurrent.atomic.AtomicLong();
    private final java.util.concurrent.atomic.AtomicLong waitMs = new java.util.concurrent.atomic.AtomicLong();

    /** What the read-ahead is doing, for /debug. */
    String stats() {
        synchronized (lock) {
            long n = Math.max(1, fetchedPieces.get());
            return "{\"total\":" + total + ",\"done\":" + done.cardinality() + ",\"playhead\":" + playhead
                    + ",\"running\":\"" + running + "\",\"wanted\":\"" + wanted + "\",\"engaged\":" + engaged
                    + ",\"fetched\":" + fetchedPieces.get() + ",\"avgMs\":" + (fetchMs.get() / n)
                    + ",\"slowestMs\":" + slowestMs.get() + ",\"failures\":" + failures.get()
                    + ",\"readerWaitMs\":" + waitMs.get() + ",\"ahead\":" + aheadChunks() + "}";
        }
    }

    private MovieBoxReadAhead(OkHttpClient client, String url, String referer, String userAgent, File dir, Budget budget) {
        /*
         * HTTP/1.1, so four workers are four connections. Over HTTP/2 OkHttp puts
         * them all on one, and on the phone (Jio) that one connection stalled
         * now and then: every piece timed out together, and the retries went
         * back to the same stalled connection. Short timeouts, so a stalled
         * connection is given up on in seconds, not ten.
         */
        this.client = client.newBuilder()
                .protocols(java.util.Collections.singletonList(okhttp3.Protocol.HTTP_1_1))
                .connectionPool(new okhttp3.ConnectionPool(WORKERS + 2, 1, java.util.concurrent.TimeUnit.MINUTES))
                .connectTimeout(6, java.util.concurrent.TimeUnit.SECONDS)
                .readTimeout(6, java.util.concurrent.TimeUnit.SECONDS)
                .build();
        this.url = url;
        this.referer = referer;
        this.userAgent = userAgent;
        this.dir = dir;
        this.budget = budget;
    }

    /**
     * Opens a film: the first piece is fetched now, which is also how its size
     * is learned, and the workers start on the rest.
     */
    static MovieBoxReadAhead open(OkHttpClient client, String url, String referer, String userAgent, File dir, Budget budget) throws IOException {
        deleteTree(dir);
        if (!dir.mkdirs() && !dir.isDirectory()) throw new IOException("no cache directory");
        MovieBoxReadAhead film = new MovieBoxReadAhead(client, url, referer, userAgent, dir, budget);
        try {
            film.keep(0, film.fetch(0));
        } catch (IOException failed) {
            deleteTree(dir);
            throw failed;
        }
        for (int i = 0; i < WORKERS; i++) {
            Thread worker = new Thread(film::work, "pingo-moviebox-ahead-" + i);
            worker.setDaemon(true);
            worker.start();
        }
        return film;
    }

    /** Whether the player read from it in the last half minute: a film on screen, not one being warmed. */
    boolean playingNow() {
        return engaged && System.currentTimeMillis() - lastServedAt < 30_000;
    }

    long total() {
        return total;
    }

    String contentType() {
        return contentType;
    }

    private int lastChunk() {
        return (int) ((total - 1) / CHUNK);
    }

    private int aheadChunks() {
        if (!engaged) return WARM_CHUNKS - 1;
        long bytes = Math.max(4L * CHUNK, budget.aheadBytes());
        return (int) Math.min(Integer.MAX_VALUE, bytes / CHUNK);
    }

    // ---------------------------------------------------------------------
    // Fetching
    // ---------------------------------------------------------------------

    private File fileFor(int index) {
        return new File(dir, Integer.toString(index));
    }

    /** One piece, from the CDN to its file. The size and type are read off the first answer. */
    private File fetch(int index) throws IOException {
        long start = (long) index * CHUNK;
        long end = total > 0 ? Math.min(total - 1, start + CHUNK - 1) : start + CHUNK - 1;
        Request.Builder builder = new Request.Builder()
                .url(url)
                .header("User-Agent", userAgent)
                .header("Range", "bytes=" + start + "-" + end);
        if (referer != null && !referer.isEmpty()) builder.header("Referer", referer);

        try (Response response = client.newCall(builder.build()).execute()) {
            if (response.code() != 206) {
                throw index == 0 ? new NotRangeable("answered " + response.code()) : new IOException("upstream " + response.code());
            }
            if (total < 0) {
                long size = sizeFrom(response.header("Content-Range"));
                if (size <= 0) throw new NotRangeable("no total size");
                total = size;
                String type = response.header("Content-Type");
                if (type != null && !type.isEmpty()) contentType = type;
                end = Math.min(total - 1, end);
            }
            long expected = end - start + 1;
            ResponseBody body = response.body();
            if (body == null) throw new IOException("empty answer");

            File part = new File(dir, index + "-" + Thread.currentThread().getId() + ".part");
            long written = 0;
            try (InputStream in = body.byteStream(); FileOutputStream out = new FileOutputStream(part)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (closed) throw new IOException("closed");
                    out.write(buffer, 0, read);
                    written += read;
                }
            }
            if (written != expected) {
                //noinspection ResultOfMethodCallIgnored
                part.delete();
                throw new IOException("short piece: " + written + " of " + expected);
            }
            return part;
        }
    }

    /** A fetched piece becomes the piece, unless another connection brought it first. */
    private void keep(int index, File part) throws IOException {
        synchronized (lock) {
            if (done.get(index)) {
                //noinspection ResultOfMethodCallIgnored
                part.delete();
                return;
            }
            File whole = fileFor(index);
            //noinspection ResultOfMethodCallIgnored
            whole.delete();
            if (!part.renameTo(whole)) throw new IOException("could not keep piece " + index);
            done.set(index);
        }
    }

    /** "bytes 0-1048575/1468006400" -> 1468006400. */
    private static long sizeFrom(String contentRange) {
        if (contentRange == null) return -1;
        int slash = contentRange.lastIndexOf('/');
        if (slash < 0) return -1;
        try {
            return Long.parseLong(contentRange.substring(slash + 1).trim());
        } catch (NumberFormatException notANumber) {
            return -1;
        }
    }

    /**
     * The next piece to fetch: one a reader is waiting for, else the nearest
     * missing one ahead of the player.
     *
     * While a reader is waiting, nothing new is started ahead. On a slow line
     * four downloads share it four ways, and the piece the player needs right
     * now (the start, or the spot after a seek) would get a quarter of it:
     * measured on a ~10 Mbps line, one 12 MB piece took 95 s that way instead
     * of 10. The pieces already on their way finish; the next start is the
     * waited-for one.
     */
    private int next() {
        int last = lastChunk();
        boolean someoneWaiting = false;
        long now = System.currentTimeMillis();
        for (int i = wanted.nextSetBit(0); i >= 0; i = wanted.nextSetBit(i + 1)) {
            if (done.get(i)) continue;
            someoneWaiting = true;
            int on = runningFor(i);
            if (on == 0) return claim(i);
            // Waited for, and slow: a second connection asks too.
            Long since = startedAt.get(i);
            if (on == 1 && since != null && now - since > HEDGE_MS) return claim(i);
        }
        if (someoneWaiting) return -1;
        int until = (int) Math.min(last, (long) playhead + aheadChunks());
        for (int i = playhead; i <= until; i++) {
            if (!done.get(i) && runningFor(i) == 0 && attemptsFor(i) < MAX_ATTEMPTS) return claim(i);
        }
        return -1;
    }

    private int claim(int index) {
        if (runningFor(index) == 0) startedAt.put(index, System.currentTimeMillis());
        running.put(index, runningFor(index) + 1);
        return index;
    }

    private void release(int index) {
        int left = runningFor(index) - 1;
        if (left > 0) running.put(index, left);
        else {
            running.remove(index);
            startedAt.remove(index);
        }
    }

    private int runningFor(int index) {
        Integer n = running.get(index);
        return n == null ? 0 : n;
    }

    private int attemptsFor(int index) {
        Integer n = attempts.get(index);
        return n == null ? 0 : n;
    }

    private void work() {
        while (!closed) {
            int index;
            synchronized (lock) {
                index = next();
                if (index < 0) {
                    try {
                        lock.wait(1000);
                    } catch (InterruptedException stop) {
                        return;
                    }
                    continue;
                }
            }
            try {
                long began = System.currentTimeMillis();
                keep(index, fetch(index));
                long took = System.currentTimeMillis() - began;
                fetchedPieces.incrementAndGet();
                fetchMs.addAndGet(took);
                slowestMs.accumulateAndGet(took, Math::max);
                synchronized (lock) {
                    release(index);
                    wanted.clear(index);
                    attempts.remove(index);
                    evict();
                    lock.notifyAll();
                }
            } catch (IOException failed) {
                int tries;
                boolean waitedFor;
                synchronized (lock) {
                    release(index);
                    waitedFor = wanted.get(index);
                    tries = attemptsFor(index) + 1;
                    attempts.put(index, tries);
                    lock.notifyAll();
                }
                failures.incrementAndGet();
                if (closed) return;
                Log.w(TAG, "piece " + index + " failed (" + tries + "): " + failed.getMessage());
                // A moment before trying again: a CDN that refused once often answers the next time.
                // The player is waiting for it: straight away, on a new connection.
                sleep(waitedFor ? 150 : Math.min(4000, 500L * tries));
            }
        }
    }

    /**
     * Keeps the pieces on disk within the budget: once there are more than it
     * allows, the ones farthest from the player go first. A piece a reader is
     * waiting for is never removed.
     */
    private void evict() {
        int keep = aheadChunks() + 8;
        int count = done.cardinality();
        while (count > keep) {
            int far = -1;
            long farDistance = -1;
            for (int i = done.nextSetBit(0); i >= 0; i = done.nextSetBit(i + 1)) {
                if (wanted.get(i)) continue;
                // Behind the player counts double: going back is rarer than going on.
                long distance = i < playhead ? 2L * (playhead - i) : (long) i - playhead;
                if (distance > farDistance) {
                    farDistance = distance;
                    far = i;
                }
            }
            if (far < 0 || far == playhead) return;
            done.clear(far);
            //noinspection ResultOfMethodCallIgnored
            fileFor(far).delete();
            count--;
        }
    }

    // ---------------------------------------------------------------------
    // Serving
    // ---------------------------------------------------------------------

    /** Writes bytes {@code start}..{@code end} (inclusive) of the film to the player, piece by piece. */
    void serve(OutputStream out, long start, long end) throws IOException {
        if (!engaged) {
            engaged = true;
            synchronized (lock) {
                lock.notifyAll();
            }
        }
        long pos = start;
        while (pos <= end) {
            if (closed) throw new IOException("closed");
            int index = (int) (pos / CHUNK);
            File piece = await(index);
            if (piece == null) throw new IOException("piece " + index + " did not arrive");
            long pieceStart = (long) index * CHUNK;
            long upTo = Math.min(end, Math.min(total - 1, pieceStart + CHUNK - 1));
            int offset = (int) (pos - pieceStart);
            int length = (int) (upTo - pos + 1);
            byte[] bytes = new byte[length];
            try (RandomAccessFile file = new RandomAccessFile(piece, "r")) {
                file.seek(offset);
                file.readFully(bytes);
            } catch (IOException evictedMeanwhile) {
                // Removed between the wait and the read: ask for it again.
                synchronized (lock) {
                    done.clear(index);
                }
                continue;
            }
            out.write(bytes);
            out.flush();
            lastServedAt = System.currentTimeMillis();
            pos = upTo + 1;
        }
    }

    /** Waits until a piece is on disk, putting it first in line; null if it could not be fetched. */
    private File await(int index) {
        long began = System.currentTimeMillis();
        long deadline = began + WAIT_MS;
        synchronized (lock) {
            if (index != playhead) {
                playhead = index;
                lock.notifyAll();
            }
            while (!closed && !done.get(index)) {
                wanted.set(index);
                lock.notifyAll();
                long left = deadline - System.currentTimeMillis();
                if (left <= 0) return null;
                try {
                    lock.wait(Math.min(left, 1000));
                } catch (InterruptedException stop) {
                    return null;
                }
            }
            waitMs.addAndGet(System.currentTimeMillis() - began);
            return closed ? null : fileFor(index);
        }
    }

    // ---------------------------------------------------------------------
    // Closing
    // ---------------------------------------------------------------------

    void close() {
        closed = true;
        synchronized (lock) {
            lock.notifyAll();
        }
        // The workers finish their current piece and stop; their files go with the directory.
        Thread cleaner = new Thread(() -> {
            sleep(1500);
            deleteTree(dir);
        }, "pingo-moviebox-clean");
        cleaner.setDaemon(true);
        cleaner.start();
    }

    static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }
}
