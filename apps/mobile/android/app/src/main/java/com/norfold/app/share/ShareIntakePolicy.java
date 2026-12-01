package com.norfold.app.share;

import com.norfold.app.file.ChatFileExportPolicy;

import java.util.ArrayList;
import java.util.List;

/**
 * Pure decision logic for the Android share-sheet intake
 * ({@link NorfoldShareTargetPlugin}).
 *
 * <p>Deliberately free of any {@code android.*} import so every rule below can
 * be exercised on the JVM. The plugin owns the Android side (Intent extras,
 * {@code ContentResolver}, transient URI grants, the cache tree) and this class
 * owns what may be accepted, what it is called, what type it travels as, and
 * how large a share may become.
 *
 * <p>The name and type rules are the ones the web uploader already enforces
 * ({@code apps/mobile/src/services/messaging/files.ts}) by delegating to
 * {@link ChatFileExportPolicy#prepareFile}: a known extension wins over a
 * lying resolver marker, an unknown type falls back to
 * {@code application/octet-stream}, and the executable/script lists are the
 * same sets {@code files.ts} refuses. One difference is deliberate: export
 * renames a refused program to {@code .download}, intake refuses it outright,
 * because the person still has the original file and nothing has been stored.
 */
public final class ShareIntakePolicy {

    /** The two actions the manifest filter accepts. */
    public static final String ACTION_SEND = "android.intent.action.SEND";
    public static final String ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE";

    /** The chat upload cap, reused rather than re-typed, so intake cannot drift. */
    public static final long MAX_ITEM_BYTES = ChatFileExportPolicy.MAX_BYTES;

    /**
     * One share can carry a burst of photos. Ten items and twice the single
     * file cap bound the staging tree at 40 MiB: enough for an album or a
     * handful of documents, small enough that a share can never fill the app
     * cache. The bound is enforced while streaming, never from a declared size.
     */
    public static final int MAX_ITEMS = 10;
    public static final long MAX_TOTAL_BYTES = 2L * MAX_ITEM_BYTES;

    /**
     * Hard bound on URIs read from one intent. Beyond {@link #MAX_ITEMS} the
     * extra entries are still recorded as refusals, so a sender that attaches
     * fifty photos never becomes fifty silent drops.
     */
    public static final int MAX_DEDUPE_URIS = 32;

    /** Shared text is a caption, not a document; a longer value is truncated. */
    public static final int MAX_TEXT_CODE_POINTS = 4096;

    /** One bridge read, matching the keyboard-media chunk size. */
    public static final int MAX_CHUNK_BYTES = 512 * 1024;

    /** A slow provider must not hold the intake slot open indefinitely. */
    public static final long MAX_COPY_MILLIS = 60_000L;

    public static final String REASON_TOO_LARGE = "too_large";
    public static final String REASON_EMPTY = "empty";
    public static final String REASON_REFUSED_TYPE = "refused_type";
    public static final String REASON_UNREADABLE = "unreadable";
    public static final String REASON_UNSUPPORTED = "unsupported";
    public static final String REASON_LIMIT = "limit";

    /** The type everything unnamed or unlisted travels as. */
    public static final String DEFAULT_MIME = ChatFileExportPolicy.OCTET_STREAM;

    private static final int MAX_CONSECUTIVE_ZERO_READS = 32;

    /** One accepted share item. These four fields are the whole JS payload. */
    public static final class Decision {
        public final boolean accepted;
        public final String name;
        public final String mime;
        public final String reason;

        private Decision(boolean accepted, String name, String mime, String reason) {
            this.accepted = accepted;
            this.name = name;
            this.mime = mime;
            this.reason = reason;
        }
    }

    private ShareIntakePolicy() {}

    /** True for the two accepted share actions only. */
    public static boolean isShareAction(String action) {
        return ACTION_SEND.equals(action) || ACTION_SEND_MULTIPLE.equals(action);
    }

    /**
     * Decides what one shared item becomes. {@code name} is the raw display
     * name (already resolved from {@code OpenableColumns.DISPLAY_NAME} or the
     * URI's last path segment); {@code resolverMime} is
     * {@code ContentResolver.getType}, which is a hint and never trusted over a
     * known extension.
     */
    public static Decision decide(String name, String resolverMime) {
        String cleaned = ChatFileExportPolicy.cleanDisplayName(name);
        String extension = ChatFileExportPolicy.extensionOf(cleaned);
        if (!extension.isEmpty() && ChatFileExportPolicy.refusedExtensions().contains(extension)) {
            return refuse(cleaned, REASON_REFUSED_TYPE);
        }
        String declared = ChatFileExportPolicy.normalizeMime(resolverMime);
        ChatFileExportPolicy.ExportFile prepared =
            ChatFileExportPolicy.prepareFile(cleaned, declared);
        if (!DEFAULT_MIME.equals(prepared.mime)) {
            // A known, safe extension won over the marker (or the marker itself
            // is allowlisted). Either way the resolved pair is the authority.
            return accept(prepared.name, prepared.mime);
        }
        if (declared != null && ChatFileExportPolicy.refusedMimes().contains(declared)) {
            return refuse(cleaned, REASON_REFUSED_TYPE);
        }
        return accept(prepared.name, DEFAULT_MIME);
    }

    /**
     * The name to use for one item: the provider's display name, else the
     * URI's last path segment, else the neutral fallback {@code cleanDisplayName}
     * supplies for an empty string. A raw id is never shown to a reader.
     */
    public static String candidateName(String displayName, String lastPathSegment) {
        if (displayName != null && !displayName.trim().isEmpty()) return displayName;
        if (lastPathSegment != null && !lastPathSegment.trim().isEmpty()) return lastPathSegment;
        return "";
    }

    /** Only {@code content://} is readable under a share grant. */
    public static boolean isSupportedScheme(String scheme) {
        return "content".equals(scheme);
    }

    /**
     * Identity de-duplication, order preserving: the same URI is routinely
     * present in both {@code ClipData} and {@code EXTRA_STREAM}, and a repeated
     * file must not be staged twice.
     */
    public static List<String> dedupe(List<String> raw) {
        List<String> out = new ArrayList<>();
        if (raw == null) return out;
        for (String value : raw) {
            if (value == null || value.trim().isEmpty()) continue;
            if (out.contains(value)) continue;
            out.add(value);
            if (out.size() == MAX_DEDUPE_URIS) break;
        }
        return out;
    }

    /**
     * Shared text, bounded: control characters other than newline and tab are
     * dropped, and the value is capped in code points so a huge caption cannot
     * become a bridge payload.
     */
    public static String boundText(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        StringBuilder out = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length() && out.length() < MAX_TEXT_CODE_POINTS * 2; ) {
            int codePoint = raw.codePointAt(i);
            i += Character.charCount(codePoint);
            if (codePoint == '\n' || codePoint == '\t') {
                out.appendCodePoint(codePoint);
                continue;
            }
            if (codePoint < 0x20 || codePoint == 0x7f) continue;
            out.appendCodePoint(codePoint);
        }
        String trimmed = out.toString().trim();
        if (trimmed.codePointCount(0, trimmed.length()) <= MAX_TEXT_CODE_POINTS) return trimmed;
        return trimmed.substring(0, trimmed.offsetByCodePoints(0, MAX_TEXT_CODE_POINTS));
    }

    /** True while the share still has an item slot left. */
    public static boolean acceptsAnotherItem(int acceptedCount) {
        return acceptedCount >= 0 && acceptedCount < MAX_ITEMS;
    }

    /**
     * Whether the next chunk read from one item stays inside the per-item cap.
     * Returns the refusal reason, or {@code null} when the chunk may be copied.
     * The check runs before the write, so an over-cap stream is aborted at the
     * boundary rather than after materialising 20 MiB plus one byte.
     */
    public static String itemChunkRefusal(long copiedSoFar, int nextRead) {
        if (nextRead <= 0) return REASON_UNREADABLE;
        if (copiedSoFar < 0L) return REASON_UNREADABLE;
        if (copiedSoFar + (long) nextRead > MAX_ITEM_BYTES) return REASON_TOO_LARGE;
        return null;
    }

    /** As {@link #itemChunkRefusal}, for the whole intake budget. */
    public static String totalChunkRefusal(long totalSoFar, int nextRead) {
        if (nextRead <= 0) return REASON_UNREADABLE;
        if (totalSoFar < 0L) return REASON_UNREADABLE;
        if (totalSoFar + (long) nextRead > MAX_TOTAL_BYTES) return REASON_LIMIT;
        return null;
    }

    /** An item that produced no bytes is refused, never staged empty. */
    public static String emptyRefusal(long copied) {
        return copied <= 0L ? REASON_EMPTY : null;
    }

    public static int maxConsecutiveZeroReads() {
        return MAX_CONSECUTIVE_ZERO_READS;
    }

    /** One {@code readSharedItem} window: bounded, inside the item, never empty. */
    public static boolean isReadableRange(long size, int offset, int length) {
        if (size <= 0L || offset < 0 || length <= 0 || length > MAX_CHUNK_BYTES) return false;
        return (long) offset + (long) length <= size;
    }

    /** A share token is a canonical UUID and nothing else. */
    public static boolean isToken(String value) {
        return ChatFileExportPolicy.isUuid(value);
    }

    private static Decision accept(String name, String mime) {
        return new Decision(true, name, mime, null);
    }

    private static Decision refuse(String name, String reason) {
        return new Decision(false, name, null, reason);
    }
}
