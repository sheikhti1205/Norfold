package com.norfold.app.share;

import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * Receives Android share-sheet payloads for {@code ACTION_SEND} and
 * {@code ACTION_SEND_MULTIPLE}.
 *
 * <p>The bytes are copied into {@code cache/share-intake/<token>/} on the
 * plugin's own worker the moment the Intent arrives, while the sender's
 * transient read grant is still valid. A {@code content://} URI is never kept
 * for a later lazy read: the sender may revoke the grant as soon as this
 * activity's task ends, so staging is the only correct order.
 *
 * <p>What crosses the bridge is a token, names, MIME types, byte counts and a
 * refusal reason per refused item. No URI, no path, no bytes. JS pulls the
 * staged bytes back in bounded chunks through {@link #readSharedItem}, exactly
 * as the composer already reads keyboard media.
 *
 * <p>Every decision about names, types and caps belongs to
 * {@link ShareIntakePolicy} (pure JVM). This class only does Android I/O.
 */
@CapacitorPlugin(name = "NorfoldShareTarget")
public final class NorfoldShareTargetPlugin extends Plugin {

    static final String CACHE_DIR = "share-intake";
    static final String META_FILE = "intake.json";
    static final String META_TEMP = "intake.json.part";

    private static final String CODE_NO_PENDING = "NO_PENDING_SHARE";
    private static final String CODE_ALREADY_CONSUMED = "SHARE_ALREADY_CONSUMED";
    private static final String CODE_UNAVAILABLE = "SHARE_UNAVAILABLE";

    private static final String MESSAGE_NO_PENDING = "That share is no longer available.";
    private static final String MESSAGE_ALREADY_CONSUMED = "That share was already claimed.";
    private static final String MESSAGE_UNAVAILABLE = "That shared item is no longer available.";

    /** Unreviewed staging older than this is deleted on every plugin load. */
    private static final long STALE_MS = 24L * 60L * 60L * 1000L;

    /** Hard ceiling on kept share trees, so a burst cannot grow the cache. */
    private static final int MAX_KEPT_SHARES = 3;

    private static final int COPY_BUFFER_BYTES = 64 * 1024;

    private static final class ItemRecord {
        final int index;
        final String name;
        final String mime;
        final long size;

        ItemRecord(int index, String name, String mime, long size) {
            this.index = index;
            this.name = name;
            this.mime = mime;
            this.size = size;
        }

        String fileName() {
            return "item-" + index;
        }
    }

    private static final class Refusal {
        final String name;
        final String reason;

        Refusal(String name, String reason) {
            this.name = name;
            this.reason = reason;
        }
    }

    private static final class Intake {
        final String token;
        final String text;
        final List<ItemRecord> items;
        final List<Refusal> refused;
        final boolean claimed;

        Intake(String token, String text, List<ItemRecord> items, List<Refusal> refused,
               boolean claimed) {
            this.token = token;
            this.text = text;
            this.items = items;
            this.refused = refused;
            this.claimed = claimed;
        }
    }

    private static final class CopyOutcome {
        final long size;
        final String reason;

        private CopyOutcome(long size, String reason) {
            this.size = size;
            this.reason = reason;
        }

        static CopyOutcome ok(long size) {
            return new CopyOutcome(size, null);
        }

        static CopyOutcome failed(String reason) {
            return new CopyOutcome(-1L, reason);
        }
    }

    private final Object metaLock = new Object();

    private volatile ExecutorService worker;

    @Override
    public void load() {
        worker = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "norfold-share-intake");
            thread.setDaemon(true);
            return thread;
        });
        try {
            worker.execute(() -> sweepShares(System.currentTimeMillis()));
        } catch (RejectedExecutionException ignored) {
            // Already tearing down; nothing to sweep.
        }
    }

    @Override
    protected void handleOnDestroy() {
        ExecutorService executor = worker;
        worker = null;
        if (executor != null) executor.shutdownNow();
        super.handleOnDestroy();
    }

    // --- host entry point --------------------------------------------------

    /**
     * Called by the host activity for a cold-start launch intent and for a
     * share delivered to the running {@code singleTask} activity. Returns true
     * when a payload was accepted for intake.
     */
    public boolean capture(Intent intent) {
        if (intent == null || !ShareIntakePolicy.isShareAction(intent.getAction())) return false;
        List<String> uris = ShareIntakePolicy.dedupe(collectUris(intent));
        String text = ShareIntakePolicy.boundText(textOf(intent));
        if (uris.isEmpty() && text.isEmpty()) return false;
        ExecutorService executor = worker;
        if (executor == null) return false;
        String token = UUID.randomUUID().toString();
        try {
            executor.execute(() -> intake(token, uris, text));
        } catch (RejectedExecutionException stopped) {
            return false;
        }
        return true;
    }

    // --- bridge methods ----------------------------------------------------

    /** The newest unclaimed share, or null. Used on app start and on mount. */
    @PluginMethod
    public void pending(PluginCall call) {
        JSObject out = new JSObject();
        Intake intake = newestUnclaimed();
        if (intake == null) {
            out.put("pending", false);
            call.resolve(out);
            return;
        }
        out.put("pending", true);
        out.put("share", payloadOf(intake));
        call.resolve(out);
    }

    /**
     * Claims one share for the composer. The payload comes back once; the
     * staged bytes stay until {@link #discard} because the caller still has to
     * read them, and a claim that deleted them would make a 20 MiB share
     * impossible to deliver.
     */
    @PluginMethod
    public void consume(PluginCall call) {
        String token = call.getString("token");
        if (!ShareIntakePolicy.isToken(token)) {
            call.reject(MESSAGE_NO_PENDING, CODE_NO_PENDING);
            return;
        }
        synchronized (metaLock) {
            File dir = shareDir(token);
            Intake intake = dir == null ? null : readMeta(dir);
            if (intake == null) {
                call.reject(MESSAGE_NO_PENDING, CODE_NO_PENDING);
                return;
            }
            if (intake.claimed) {
                call.reject(MESSAGE_ALREADY_CONSUMED, CODE_ALREADY_CONSUMED);
                return;
            }
            Intake claimed = new Intake(intake.token, intake.text, intake.items, intake.refused, true);
            if (!writeMeta(dir, claimed)) {
                call.reject(MESSAGE_NO_PENDING, CODE_NO_PENDING);
                return;
            }
            JSObject out = new JSObject();
            out.put("share", payloadOf(claimed));
            call.resolve(out);
        }
    }

    /** Drops one share and every staged byte it owned. */
    @PluginMethod
    public void discard(PluginCall call) {
        String token = call.getString("token");
        boolean discarded = false;
        if (ShareIntakePolicy.isToken(token)) {
            synchronized (metaLock) {
                File dir = shareDir(token);
                if (dir != null) discarded = deleteTree(dir);
            }
        }
        JSObject out = new JSObject();
        out.put("discarded", discarded);
        call.resolve(out);
    }

    /**
     * One bounded chunk of a claimed item's staged bytes. The token is the only
     * handle: no path and no URI leaves native.
     */
    @PluginMethod
    public void readSharedItem(PluginCall call) {
        String token = call.getString("token");
        Integer index = call.getInt("index");
        Integer offset = call.getInt("offset");
        Integer length = call.getInt("length");
        if (!ShareIntakePolicy.isToken(token) || index == null || index < 0
                || offset == null || length == null) {
            call.reject(MESSAGE_UNAVAILABLE, CODE_UNAVAILABLE);
            return;
        }
        File dir = shareDir(token);
        Intake intake = dir == null ? null : readMeta(dir);
        if (intake == null || !intake.claimed || index >= intake.items.size()) {
            call.reject(MESSAGE_UNAVAILABLE, CODE_UNAVAILABLE);
            return;
        }
        ItemRecord item = intake.items.get(index);
        if (!ShareIntakePolicy.isReadableRange(item.size, offset, length)) {
            call.reject(MESSAGE_UNAVAILABLE, CODE_UNAVAILABLE);
            return;
        }
        byte[] buffer = new byte[length];
        try (RandomAccessFile file = new RandomAccessFile(new File(dir, item.fileName()), "r")) {
            file.seek(offset);
            file.readFully(buffer, 0, length);
        } catch (IOException | RuntimeException unreadable) {
            call.reject(MESSAGE_UNAVAILABLE, CODE_UNAVAILABLE);
            return;
        }
        JSObject out = new JSObject();
        out.put("base64", Base64.encodeToString(buffer, Base64.NO_WRAP));
        out.put("nextOffset", offset + length);
        out.put("size", item.size);
        call.resolve(out);
    }

    // --- intake ------------------------------------------------------------

    private void intake(String token, List<String> uris, String text) {
        File root = shareRoot();
        if (root == null) return;
        File dir = new File(root, token);
        if (!dir.isDirectory() && !dir.mkdirs()) return;

        List<ItemRecord> items = new ArrayList<>();
        List<Refusal> refused = new ArrayList<>();
        long total = 0L;

        for (String raw : uris) {
            Uri uri;
            try {
                uri = Uri.parse(raw);
            } catch (RuntimeException malformed) {
                refused.add(new Refusal("", ShareIntakePolicy.REASON_UNSUPPORTED));
                continue;
            }
            if (!ShareIntakePolicy.isSupportedScheme(uri.getScheme())) {
                refused.add(new Refusal("", ShareIntakePolicy.REASON_UNSUPPORTED));
                continue;
            }
            String name = resolveName(uri);
            if (!ShareIntakePolicy.acceptsAnotherItem(items.size())) {
                refused.add(new Refusal(name, ShareIntakePolicy.REASON_LIMIT));
                continue;
            }
            ShareIntakePolicy.Decision decision = ShareIntakePolicy.decide(name, resolverType(uri));
            if (!decision.accepted) {
                refused.add(new Refusal(decision.name, decision.reason));
                continue;
            }
            File target = new File(dir, "item-" + items.size());
            CopyOutcome outcome = copy(
                uri, target, total, System.currentTimeMillis() + ShareIntakePolicy.MAX_COPY_MILLIS);
            if (outcome.reason != null) {
                deleteQuietly(target);
                refused.add(new Refusal(decision.name, outcome.reason));
                continue;
            }
            items.add(new ItemRecord(items.size(), decision.name, decision.mime, outcome.size));
            total += outcome.size;
        }

        Intake intake = new Intake(token, text, items, refused, false);
        if (!writeMeta(dir, intake)) {
            deleteTree(dir);
            return;
        }
        // Keep the tree bounded on the same worker, but never delete a tree a
        // composer has already claimed: that is a delivery in progress.
        sweepShares(System.currentTimeMillis());
        // Nothing to hand over (no bytes, no caption) is still reported: a
        // refusal the person cannot see is not a refusal.
        notifyListeners("shareReceived", payloadOf(intake));
    }

    private CopyOutcome copy(Uri uri, File target, long totalSoFar, long deadline) {
        ContentResolver resolver = getContext().getContentResolver();
        InputStream input = null;
        FileOutputStream output = null;
        long copied = 0L;
        try {
            input = resolver.openInputStream(uri);
            if (input == null) return CopyOutcome.failed(ShareIntakePolicy.REASON_UNREADABLE);
            output = new FileOutputStream(target);
            byte[] buffer = new byte[COPY_BUFFER_BYTES];
            int zeroReads = 0;
            while (true) {
                if (System.currentTimeMillis() > deadline
                        || Thread.currentThread().isInterrupted()) {
                    return CopyOutcome.failed(ShareIntakePolicy.REASON_UNREADABLE);
                }
                int read = input.read(buffer);
                if (read < 0) break;
                if (read == 0) {
                    if (++zeroReads > ShareIntakePolicy.maxConsecutiveZeroReads()) {
                        return CopyOutcome.failed(ShareIntakePolicy.REASON_UNREADABLE);
                    }
                    continue;
                }
                zeroReads = 0;
                String refusal = ShareIntakePolicy.itemChunkRefusal(copied, read);
                if (refusal == null) {
                    refusal = ShareIntakePolicy.totalChunkRefusal(totalSoFar + copied, read);
                }
                if (refusal != null) return CopyOutcome.failed(refusal);
                output.write(buffer, 0, read);
                copied += read;
            }
            output.flush();
            output.getFD().sync();
            String empty = ShareIntakePolicy.emptyRefusal(copied);
            if (empty != null) return CopyOutcome.failed(empty);
            return CopyOutcome.ok(copied);
        } catch (IOException | RuntimeException refusedRead) {
            return CopyOutcome.failed(ShareIntakePolicy.REASON_UNREADABLE);
        } finally {
            closeQuietly(input);
            closeQuietly(output);
        }
    }

    /** Display name, else last path segment, else the neutral fallback. */
    private String resolveName(Uri uri) {
        String display = null;
        try (Cursor cursor = getContext().getContentResolver().query(
                uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (column >= 0 && !cursor.isNull(column)) display = cursor.getString(column);
            }
        } catch (RuntimeException ignored) {
            // A provider that cannot answer is answered by the path fallback.
        }
        String last = null;
        try {
            last = uri.getLastPathSegment();
        } catch (RuntimeException ignored) {
            // Nothing to add; the neutral fallback still applies.
        }
        return ShareIntakePolicy.candidateName(display, last);
    }

    private String resolverType(Uri uri) {
        try {
            return getContext().getContentResolver().getType(uri);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    // --- intent reading ----------------------------------------------------

    /**
     * Every stream URI in the intent. {@code ClipData} comes first because that
     * is the representation the transient grant is attached to; the legacy
     * {@code EXTRA_STREAM} is still read for senders that only populate it.
     */
    private static List<String> collectUris(Intent intent) {
        List<String> uris = new ArrayList<>();
        android.content.ClipData clip = intent.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri uri = clip.getItemAt(i).getUri();
                if (uri != null) uris.add(uri.toString());
            }
        }
        Object extra;
        try {
            extra = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        } catch (RuntimeException incompatible) {
            extra = null;
        }
        if (extra instanceof Uri) {
            uris.add(extra.toString());
        } else if (extra instanceof ArrayList) {
            for (Object entry : (ArrayList<?>) extra) {
                if (entry instanceof Uri) uris.add(entry.toString());
            }
        }
        return uris;
    }

    private static String textOf(Intent intent) {
        try {
            CharSequence extra = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            return extra == null ? "" : extra.toString();
        } catch (RuntimeException ignored) {
            return "";
        }
    }

    // --- staging tree ------------------------------------------------------

    private File shareRoot() {
        File root = new File(getContext().getCacheDir(), CACHE_DIR);
        if (root.isDirectory()) return root;
        return root.mkdirs() ? root : null;
    }

    /** The token's directory, or null when the token names no directory we own. */
    private File shareDir(String token) {
        if (!ShareIntakePolicy.isToken(token)) return null;
        File root = shareRoot();
        if (root == null) return null;
        File dir = new File(root, token);
        return dir.isDirectory() ? dir : null;
    }

    private Intake newestUnclaimed() {
        File root = shareRoot();
        if (root == null) return null;
        File[] children = root.listFiles();
        if (children == null) return null;
        // Newest *unclaimed* wins. Skipping a claimed tree instead of stopping
        // at it keeps an older staged share reachable while a newer one is
        // already being delivered.
        Intake newest = null;
        long newestModified = Long.MIN_VALUE;
        for (File child : children) {
            if (!child.isDirectory()) continue;
            if (!ShareIntakePolicy.isToken(child.getName())) continue;
            long modified = child.lastModified();
            if (modified <= newestModified) continue;
            Intake intake = readMeta(child);
            if (intake == null || intake.claimed) continue;
            newest = intake;
            newestModified = modified;
        }
        return newest;
    }

    /**
     * Prunes the intake tree on the plugin worker: anything older than the
     * 24 h window first, then the oldest unclaimed trees until at most
     * {@link #MAX_KEPT_SHARES} remain. Only token-named directories are ever
     * considered, so nothing else in the app cache can be touched. A claimed
     * tree younger than the window is a delivery in progress and is skipped by
     * the count cap.
     */
    private void sweepShares(long nowMillis) {
        File root = shareRoot();
        if (root == null) return;
        File[] children = root.listFiles();
        if (children == null) return;
        List<File> shares = new ArrayList<>();
        for (File child : children) {
            if (!child.isDirectory()) continue;
            if (!ShareIntakePolicy.isToken(child.getName())) continue;
            long modified = child.lastModified();
            if (modified <= 0L || modified > nowMillis) continue;
            if (nowMillis - modified >= STALE_MS) {
                deleteTree(child);
                continue;
            }
            shares.add(child);
        }
        if (shares.size() <= MAX_KEPT_SHARES) return;
        shares.sort((left, right) -> Long.compare(left.lastModified(), right.lastModified()));
        int remaining = shares.size();
        for (File share : shares) {
            if (remaining <= MAX_KEPT_SHARES) return;
            Intake intake = readMeta(share);
            if (intake != null && intake.claimed) continue;
            if (deleteTree(share)) remaining--;
        }
    }

    private boolean writeMeta(File dir, Intake intake) {
        File temp = new File(dir, META_TEMP);
        File destination = new File(dir, META_FILE);
        JSONObject meta;
        try {
            meta = new JSONObject();
            meta.put("token", intake.token);
            meta.put("text", intake.text);
            meta.put("claimed", intake.claimed);
            JSONArray items = new JSONArray();
            for (ItemRecord item : intake.items) {
                JSONObject entry = new JSONObject();
                entry.put("index", item.index);
                entry.put("name", item.name);
                entry.put("mime", item.mime);
                entry.put("size", item.size);
                items.put(entry);
            }
            meta.put("items", items);
            JSONArray refused = new JSONArray();
            for (Refusal refusedItem : intake.refused) {
                JSONObject entry = new JSONObject();
                entry.put("name", refusedItem.name);
                entry.put("reason", refusedItem.reason);
                refused.put(entry);
            }
            meta.put("refused", refused);
        } catch (JSONException impossible) {
            return false;
        }
        try (FileOutputStream output = new FileOutputStream(temp)) {
            output.write(meta.toString().getBytes(StandardCharsets.UTF_8));
            output.flush();
            output.getFD().sync();
        } catch (IOException | RuntimeException unwritable) {
            deleteQuietly(temp);
            return false;
        }
        if (temp.renameTo(destination)) return true;
        deleteQuietly(temp);
        return false;
    }

    private static Intake readMeta(File dir) {
        File metaFile = new File(dir, META_FILE);
        if (!metaFile.isFile()) return null;
        String text;
        try (FileInputStream input = new FileInputStream(metaFile)) {
            byte[] buffer = new byte[(int) Math.min(metaFile.length(), 256L * 1024L)];
            int read = 0;
            while (read < buffer.length) {
                int step = input.read(buffer, read, buffer.length - read);
                if (step < 0) break;
                read += step;
            }
            text = new String(buffer, 0, read, StandardCharsets.UTF_8);
        } catch (IOException | RuntimeException unreadable) {
            return null;
        }
        try {
            JSONObject meta = new JSONObject(text);
            String token = meta.optString("token", "");
            if (!ShareIntakePolicy.isToken(token) || !token.equals(dir.getName())) return null;
            List<ItemRecord> items = new ArrayList<>();
            JSONArray itemArray = meta.optJSONArray("items");
            if (itemArray != null) {
                for (int i = 0; i < itemArray.length(); i++) {
                    JSONObject entry = itemArray.optJSONObject(i);
                    if (entry == null) continue;
                    long size = entry.optLong("size", -1L);
                    int index = entry.optInt("index", -1);
                    if (size <= 0L || index != items.size()) return null;
                    items.add(new ItemRecord(
                        index,
                        entry.optString("name", "file"),
                        entry.optString("mime", ShareIntakePolicy.DEFAULT_MIME),
                        size
                    ));
                }
            }
            List<Refusal> refused = new ArrayList<>();
            JSONArray refusedArray = meta.optJSONArray("refused");
            if (refusedArray != null) {
                for (int i = 0; i < refusedArray.length(); i++) {
                    JSONObject entry = refusedArray.optJSONObject(i);
                    if (entry == null) continue;
                    refused.add(new Refusal(
                        entry.optString("name", ""),
                        entry.optString("reason", ShareIntakePolicy.REASON_UNREADABLE)
                    ));
                }
            }
            return new Intake(token, meta.optString("text", ""), items, refused,
                meta.optBoolean("claimed", false));
        } catch (JSONException malformed) {
            return null;
        }
    }

    private static JSObject payloadOf(Intake intake) {
        JSObject out = new JSObject();
        out.put("token", intake.token);
        out.put("text", intake.text);
        JSONArray items = new JSONArray();
        for (ItemRecord item : intake.items) {
            JSObject entry = new JSObject();
            entry.put("index", item.index);
            entry.put("name", item.name);
            entry.put("mime", item.mime);
            entry.put("size", item.size);
            items.put(entry);
        }
        out.put("items", items);
        JSONArray refused = new JSONArray();
        for (Refusal item : intake.refused) {
            JSObject entry = new JSObject();
            entry.put("name", item.name);
            entry.put("reason", item.reason);
            refused.put(entry);
        }
        out.put("refused", refused);
        out.put("itemCount", intake.items.size());
        out.put("refusedCount", intake.refused.size());
        return out;
    }

    // --- file helpers ------------------------------------------------------

    private static boolean deleteTree(File dir) {
        if (dir == null || !dir.isDirectory()) return false;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory()) {
                    deleteTree(child);
                } else {
                    child.delete();
                }
            }
        }
        return dir.delete();
    }

    private static void deleteQuietly(File file) {
        if (file == null) return;
        try {
            file.delete();
        } catch (RuntimeException ignored) {
            // Best effort cleanup of a file this intake created.
        }
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (IOException | RuntimeException ignored) {
            // The copy outcome is decided by the bytes, not by a close.
        }
    }
}
