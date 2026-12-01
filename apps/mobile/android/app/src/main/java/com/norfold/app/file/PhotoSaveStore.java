package com.norfold.app.file;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Bounded, chunked byte writer for one conversation photo.
 *
 * <p>The viewer already holds the decrypted bytes, so a photo save needs no
 * network, no signed URL and no privileged server surface. The JS side sends the
 * bytes in base64 chunks; this class owns the only place they touch disk before
 * the plugin publishes them to Downloads.
 *
 * <p>Bounds, all enforced here rather than trusted from the caller: one photo is
 * at most {@link ChatFileExportPolicy#MAX_BYTES} (20 MiB, the same ceiling as a
 * chat file), one decoded chunk is at most {@link #MAX_CHUNK_BYTES} (512 KiB),
 * and at most {@link #MAX_ACTIVE_SAVES} saves may be open at once. A refused
 * chunk, an overrun against the declared size, a cancelled handle or a final
 * count that does not equal the declared size deletes the partial file and
 * retires the handle: nothing half-written is ever left behind.
 *
 * <p>Deliberately free of any {@code android.*} import, so the whole lifecycle
 * (begin / append / finish / cancel) runs in the JVM test. The plugin owns the
 * Android half: a pending MediaStore row is inserted only after {@link #finish}
 * confirms the exact byte count, then cleared once the copy is complete. That
 * order is deliberate — a row inserted at {@code begin} would outlive a killed
 * process as an invisible pending entry holding the display name, while a cache
 * temp file is swept by {@link #sweep}.
 */
public final class PhotoSaveStore {

    /** One decoded chunk never exceeds 512 KiB. */
    public static final int MAX_CHUNK_BYTES = 512 * 1024;

    /** At most one photo save is open on a plugin instance at a time. */
    public static final int MAX_ACTIVE_SAVES = 1;

    /** Cache temps from a process that died mid-save are removed after a day. */
    public static final long ORPHAN_MAX_AGE_MS = 24L * 60L * 60L * 1000L;

    private static final String SUFFIX = ".part";

    /** The still-image containers a photo save may publish. */
    private static final java.util.Set<String> PHOTO_MIMES = new java.util.HashSet<>(
        java.util.Arrays.asList("image/jpeg", "image/png", "image/webp")
    );

    /** A refusal that carries the bridge code the JS service already maps. */
    public static final class Refused extends Exception {
        public final String code;

        Refused(String code) {
            super(ChatFileExportPolicy.messageFor(code));
            this.code = code;
        }
    }

    /** A fully written, size-checked temp file awaiting platform publication. */
    public static final class Finished {
        final String handle;
        final File file;
        public final String name;
        public final String mime;
        public final long byteSize;
        private final AtomicBoolean cancelled = new AtomicBoolean(false);

        Finished(String handle, File file, String name, String mime, long byteSize) {
            this.handle = handle;
            this.file = file;
            this.name = name;
            this.mime = mime;
            this.byteSize = byteSize;
        }

        /** True once {@link PhotoSaveStore#cancel(String)} reached this save. */
        public boolean isCancelled() {
            return cancelled.get();
        }
    }

    private static final class Entry {
        final String name;
        final String mime;
        final long byteSize;
        final File file;
        final FileOutputStream output;
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        long written;

        Entry(String name, String mime, long byteSize, File file, FileOutputStream output) {
            this.name = name;
            this.mime = mime;
            this.byteSize = byteSize;
            this.file = file;
            this.output = output;
        }
    }

    private final File root;
    private final Map<String, Entry> entries = new ConcurrentHashMap<>();
    private final Map<String, Finished> finished = new ConcurrentHashMap<>();

    public PhotoSaveStore(File root) {
        this.root = root;
    }

    /**
     * Sanitises the name/MIME with the same policy a chat-file export uses,
     * enforces the 20 MiB ceiling, creates an empty temp file and returns the
     * opaque handle. The declared MIME must be a still image and must agree
     * with the type the name derives. A handle is per instance, single use,
     * and never contains a path: it is a fresh UUID.
     */
    public synchronized String begin(String requestId, String rawName, String declaredMime, long byteSize)
        throws Refused {
        if (!ChatFileExportPolicy.isUuid(requestId)) throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        if (!ChatFileExportPolicy.isAllowedByteSize(byteSize)) throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        ChatFileExportPolicy.ExportFile prepared = ChatFileExportPolicy.prepareFile(rawName, declaredMime);
        // A chat file export lets a known extension win over a lying marker
        // because the file is saved under its real type. A photo save instead
        // publishes bytes to a gallery entry whose type it asserts, so the
        // declared type must name a still image and agree with the type the
        // name derives. When they disagree, the bytes cannot be trusted to
        // match either.
        String declared = ChatFileExportPolicy.normalizeMime(declaredMime);
        if (declared == null
            || !PHOTO_MIMES.contains(declared)
            || !declared.equals(prepared.mime)) {
            throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        }
        if (entries.size() + finished.size() >= MAX_ACTIVE_SAVES) {
            throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        }
        FileOutputStream output = null;
        try {
            if (!root.isDirectory() && !root.mkdirs()) {
                throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
            }
            String handle = UUID.randomUUID().toString();
            File file = new File(root, handle + SUFFIX);
            output = new FileOutputStream(file);
            entries.put(handle, new Entry(prepared.name, prepared.mime, byteSize, file, output));
            return handle;
        } catch (IOException refused) {
            closeQuietly(output);
            throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        }
    }

    /**
     * Appends one strict-base64 chunk and returns the running total. A malformed
     * or oversized chunk, or one that would pass the declared size, aborts the
     * save (partial deleted, handle retired) and refuses.
     */
    public long append(String handle, String base64) throws Refused {
        Entry entry = require(handle);
        if (entry.cancelled.get()) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_CANCELLED);
        }
        byte[] chunk;
        try {
            chunk = decodeBase64(base64);
        } catch (IllegalArgumentException refused) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        }
        if (chunk.length == 0 || chunk.length > MAX_CHUNK_BYTES) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        }
        if (chunk.length > entry.byteSize - entry.written) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_SIZE_MISMATCH);
        }
        try {
            entry.output.write(chunk);
            entry.output.flush();
        } catch (IOException refused) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        }
        entry.written += chunk.length;
        return entry.written;
    }

    /**
     * Closes the temp file and refuses unless the written count equals the
     * declared size. On a mismatch the partial file is deleted and the handle is
     * retired; on success the handle moves to the finished set so a late cancel
     * can still reach the publication copy.
     */
    public Finished finish(String handle) throws Refused {
        Entry entry = require(handle);
        if (entry.cancelled.get()) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_CANCELLED);
        }
        if (entry.written != entry.byteSize) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_SIZE_MISMATCH);
        }
        try {
            entry.output.flush();
            entry.output.getFD().sync();
        } catch (IOException refused) {
            abort(handle, entry);
            throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        }
        closeQuietly(entry.output);
        entries.remove(handle);
        Finished ready = new Finished(handle, entry.file, entry.name, entry.mime, entry.byteSize);
        finished.put(handle, ready);
        return ready;
    }

    /**
     * Cancels an open or just-finished save. Returns false for a handle that is
     * unknown, already discarded, or was never issued by this instance. The temp
     * file is deleted immediately; an in-flight publication copy notices the flag
     * and publishes nothing.
     */
    public boolean cancel(String handle) {
        Entry entry = entries.remove(handle);
        if (entry != null) {
            entry.cancelled.set(true);
            closeQuietly(entry.output);
            deleteQuietly(entry.file);
            return true;
        }
        Finished ready = finished.get(handle);
        if (ready == null) return false;
        ready.cancelled.set(true);
        deleteQuietly(ready.file);
        return true;
    }

    /** Deletes a published (or abandoned) temp file and forgets its handle. */
    public void discard(Finished ready) {
        if (ready == null) return;
        finished.remove(ready.handle);
        deleteQuietly(ready.file);
    }

    /** Cancels and deletes every save this instance still owns. */
    public void cancelAll() {
        for (String handle : entries.keySet()) cancel(handle);
        for (String handle : finished.keySet()) {
            Finished ready = finished.remove(handle);
            if (ready != null) {
                ready.cancelled.set(true);
                deleteQuietly(ready.file);
            }
        }
    }

    /**
     * Removes {@code *.part} files older than {@link #ORPHAN_MAX_AGE_MS} from
     * {@code root}. Only this plugin's own cache directory is ever inspected.
     */
    public static void sweep(File root, long now) {
        File[] files = root.listFiles();
        if (files == null) return;
        long cutoff = now - ORPHAN_MAX_AGE_MS;
        for (File file : files) {
            if (!file.isFile() || !file.getName().endsWith(SUFFIX)) continue;
            long modified = file.lastModified();
            if (modified > 0L && modified < cutoff) deleteQuietly(file);
        }
    }

    private Entry require(String handle) throws Refused {
        Entry entry = handle == null ? null : entries.get(handle);
        if (entry == null) throw new Refused(ChatFileExportPolicy.CODE_INVALID_REQUEST);
        return entry;
    }

    private void abort(String handle, Entry entry) {
        entries.remove(handle);
        entry.cancelled.set(true);
        closeQuietly(entry.output);
        deleteQuietly(entry.file);
    }

    /**
     * Strict standard base64: A-Z a-z 0-9 + /, padding only in the final quad,
     * length a multiple of four, no whitespace and no data URLs. Written here
     * rather than taken from {@code java.util.Base64} because it must decode the
     * same way on API 24 and on the JVM.
     */
    static byte[] decodeBase64(String value) {
        if (value == null || value.isEmpty() || value.length() % 4 != 0) {
            throw new IllegalArgumentException("base64 length");
        }
        int length = value.length();
        int padding = 0;
        if (value.charAt(length - 1) == '=') padding++;
        if (value.charAt(length - 2) == '=') padding++;
        if (padding > 2) throw new IllegalArgumentException("base64 padding");
        int dataLength = length - padding;
        int outLength = (length / 4) * 3 - padding;
        byte[] out = new byte[outLength];
        int buffer = 0;
        int bits = 0;
        int index = 0;
        for (int i = 0; i < dataLength; i++) {
            int sextet = sextet(value.charAt(i));
            if (sextet < 0) throw new IllegalArgumentException("base64 alphabet");
            buffer = (buffer << 6) | sextet;
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                out[index++] = (byte) (buffer >> bits);
            }
        }
        if (index != outLength) throw new IllegalArgumentException("base64 size");
        return out;
    }

    private static int sextet(char c) {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+') return 62;
        if (c == '/') return 63;
        return -1;
    }

    private static void closeQuietly(FileOutputStream output) {
        if (output == null) return;
        try {
            output.close();
        } catch (IOException ignored) {
            // The handle is already retired; the bytes on disk are deleted next.
        }
    }

    private static void deleteQuietly(File file) {
        if (file == null) return;
        try {
            file.delete();
        } catch (RuntimeException ignored) {
            // Best effort cleanup of bytes this instance created.
        }
    }
}
