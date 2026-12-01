package com.norfold.app.file;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Arrays;

/**
 * JVM rules for the photo byte lane. Pure Java: no Android framework, no
 * MediaStore, no network. The Android publication step (pending row insert at
 * completion, FileProvider-less legacy copy) is source-only here and stays
 * UNVERIFIED until an authorized device/CI run.
 */
public class PhotoSaveStoreTest {

    private static final String REQUEST = "11111111-1111-4111-8111-111111111111";
    private static final String PHOTO_ID = "44444444-4444-4444-8444-444444444444";
    private static final String NAME = "norfold-photo-" + PHOTO_ID + ".jpg";
    private static final String MIME = "image/jpeg";

    private File root;
    private PhotoSaveStore store;

    @Before
    public void setUp() throws IOException {
        root = Files.createTempDirectory("photo-save").toFile();
        store = new PhotoSaveStore(root);
    }

    @After
    public void tearDown() {
        store.cancelAll();
        deleteTree(root);
    }

    private static byte[] payload(int size) {
        byte[] bytes = new byte[size];
        for (int i = 0; i < size; i++) bytes[i] = (byte) (i % 251);
        return bytes;
    }

    private static String base64(byte[] bytes) {
        return java.util.Base64.getEncoder().encodeToString(bytes);
    }

    private static int fileCount(File dir) {
        File[] files = dir.listFiles();
        return files == null ? 0 : files.length;
    }

    private static void deleteTree(File dir) {
        File[] files = dir.listFiles();
        if (files != null) {
            for (File file : files) {
                if (file.isDirectory()) deleteTree(file);
                else file.delete();
            }
        }
        dir.delete();
    }

    // --- round trip --------------------------------------------------------

    @Test
    public void appendsChunksAndFinishesWithTheExactByteCount() throws Exception {
        byte[] bytes = payload(PhotoSaveStore.MAX_CHUNK_BYTES + 77);
        String handle = store.begin(REQUEST, NAME, MIME, bytes.length);
        assertNotNull(handle);
        assertFalse(handle.contains("/"));

        long written = 0L;
        for (int offset = 0; offset < bytes.length; offset += PhotoSaveStore.MAX_CHUNK_BYTES) {
            byte[] chunk = Arrays.copyOfRange(
                bytes, offset, Math.min(offset + PhotoSaveStore.MAX_CHUNK_BYTES, bytes.length));
            written = store.append(handle, base64(chunk));
        }
        assertEquals(bytes.length, written);

        PhotoSaveStore.Finished finished = store.finish(handle);
        assertEquals(bytes.length, finished.byteSize);
        assertEquals(NAME, finished.name);
        assertEquals(MIME, finished.mime);
        assertArrayEquals(bytes, Files.readAllBytes(finished.file.toPath()));
        store.discard(finished);
        assertEquals(0, fileCount(root));
    }

    // --- size discipline ---------------------------------------------------

    @Test
    public void aDeclaredSizeMismatchLeavesNoFileAndRetiresTheHandle() throws Exception {
        String handle = store.begin(REQUEST, NAME, MIME, 10);
        store.append(handle, base64(payload(9)));

        try {
            store.finish(handle);
            fail("a short photo must not finish");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_SIZE_MISMATCH, refused.code);
        }
        assertEquals(0, fileCount(root));
        assertFalse(store.cancel(handle));
    }

    @Test
    public void refusesAChunkAboveTheDecodedCapAndDeletesTheTemp() throws Exception {
        String handle = store.begin(REQUEST, NAME, MIME, PhotoSaveStore.MAX_CHUNK_BYTES * 2L);
        try {
            store.append(handle, base64(payload(PhotoSaveStore.MAX_CHUNK_BYTES + 1)));
            fail("an oversized chunk must be refused");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_INVALID_REQUEST, refused.code);
        }
        assertEquals(0, fileCount(root));
        assertFalse(store.cancel(handle));
    }

    @Test
    public void refusesAChunkThatWouldPassTheDeclaredSize() throws Exception {
        String handle = store.begin(REQUEST, NAME, MIME, 100);
        try {
            store.append(handle, base64(payload(101)));
            fail("bytes above the declared size must be refused");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_SIZE_MISMATCH, refused.code);
        }
        assertEquals(0, fileCount(root));
    }

    @Test
    public void refusesAnEmptyOrNonBase64Chunk() throws Exception {
        String handle = store.begin(REQUEST, NAME, MIME, 16);
        assertRefused(handle, "", ChatFileExportPolicy.CODE_INVALID_REQUEST);
        handle = store.begin(REQUEST, NAME, MIME, 16);
        assertRefused(handle, "not base64!", ChatFileExportPolicy.CODE_INVALID_REQUEST);
        handle = store.begin(REQUEST, NAME, MIME, 16);
        assertRefused(handle, "AAA", ChatFileExportPolicy.CODE_INVALID_REQUEST);
        assertEquals(0, fileCount(root));
    }

    private void assertRefused(String handle, String chunk, String code) {
        try {
            store.append(handle, chunk);
            fail("a malformed chunk must be refused");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(code, refused.code);
        }
    }

    // --- lifecycle ---------------------------------------------------------

    @Test
    public void cancelDeletesTheTempAndRetiresTheHandle() throws Exception {
        String handle = store.begin(REQUEST, NAME, MIME, 100);
        store.append(handle, base64(payload(10)));
        assertEquals(1, fileCount(root));

        assertTrue(store.cancel(handle));
        assertEquals(0, fileCount(root));
        assertFalse(store.cancel(handle));
        try {
            store.append(handle, base64(payload(1)));
            fail("a cancelled handle must stay closed");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_INVALID_REQUEST, refused.code);
        }
    }

    @Test
    public void aFinishedHandleCannotBeReused() throws Exception {
        String handle = store.begin(REQUEST, NAME, MIME, 4);
        store.append(handle, base64(payload(4)));
        PhotoSaveStore.Finished finished = store.finish(handle);

        try {
            store.finish(handle);
            fail("a finished handle must not finish twice");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_INVALID_REQUEST, refused.code);
        }
        try {
            store.append(handle, base64(payload(1)));
            fail("a finished handle must not accept bytes");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_INVALID_REQUEST, refused.code);
        }
        // The finished temp still belongs to the publication step; a late
        // cancel can reach it, and discard is what finally removes it.
        assertTrue(store.cancel(handle));
        assertFalse(finished.file.exists());
        assertEquals(0, fileCount(root));
    }

    @Test
    public void aHandleFromAnotherInstanceIsRefused() throws Exception {
        String handle = store.begin(REQUEST, NAME, MIME, 4);
        PhotoSaveStore other = new PhotoSaveStore(root);
        try {
            other.append(handle, base64(payload(1)));
            fail("handles are per instance");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_INVALID_REQUEST, refused.code);
        }
        assertTrue(store.cancel(handle));
    }

    @Test
    public void onlyOneSaveMayBeOpenAtATime() throws Exception {
        String first = store.begin(REQUEST, NAME, MIME, 4);
        try {
            store.begin(REQUEST, NAME, MIME, 4);
            fail("a second open save must be refused");
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_INVALID_REQUEST, refused.code);
        }
        store.cancel(first);
        assertNotNull(store.begin(REQUEST, NAME, MIME, 4));
    }

    // --- policy ------------------------------------------------------------

    @Test
    public void appliesTheChatFileSizeNameAndMimePolicy() throws Exception {
        // Name is sanitised with the same rules a chat file uses.
        String handle = store.begin(REQUEST, "a/b.jpg", "image/jpeg", 1);
        store.append(handle, base64(payload(1)));
        PhotoSaveStore.Finished finished = store.finish(handle);
        assertEquals("a-b.jpg", finished.name);
        assertEquals("image/jpeg", finished.mime);
        store.discard(finished);

        // The 20 MiB ceiling is the chat-file ceiling.
        assertBeginRefused(REQUEST, NAME, MIME, ChatFileExportPolicy.MAX_BYTES + 1L);
        assertBeginRefused(REQUEST, NAME, MIME, 0L);
        // A photo save publishes still images only.
        assertBeginRefused(REQUEST, NAME, "image/gif", 4L);
        // An executable name is neutralised to octet-stream, which is not a photo.
        assertBeginRefused(REQUEST, "setup.exe", "image/jpeg", 4L);
        // The request id must be one of our UUIDs.
        assertBeginRefused("not-a-uuid", NAME, MIME, 4L);
    }

    private void assertBeginRefused(String requestId, String name, String mime, long size)
        throws Exception {
        try {
            store.begin(requestId, name, mime, size);
            fail("begin must refuse " + name + " / " + mime + " / " + size);
        } catch (PhotoSaveStore.Refused refused) {
            assertEquals(ChatFileExportPolicy.CODE_INVALID_REQUEST, refused.code);
        }
    }

    // --- photo MIME must match the name ------------------------------------

    @Test
    public void refusesADeclaredTypeThatDisagreesWithTheNameExtension() throws Exception {
        // The failing case: a ".jpg" name derives image/jpeg, so a declared
        // image/gif is not a still image this lane can publish.
        assertBeginRefused(REQUEST, NAME, "image/gif", 4L);
        // And the reverse: a declared image/jpeg under a ".png" name disagrees
        // with the type the name derives.
        assertBeginRefused(REQUEST, "norfold-photo-" + PHOTO_ID + ".png", MIME, 4L);
    }

    @Test
    public void refusesAMissingOrBlankDeclaredMime() throws Exception {
        assertBeginRefused(REQUEST, NAME, null, 4L);
        assertBeginRefused(REQUEST, NAME, "", 4L);
        assertBeginRefused(REQUEST, NAME, "   ", 4L);
        assertEquals(0, fileCount(root));
    }

    @Test
    public void acceptsAMatchingStillImageAndFinishes() throws Exception {
        byte[] bytes = payload(37);
        String handle = store.begin(REQUEST, NAME, MIME, bytes.length);
        assertEquals(bytes.length, store.append(handle, base64(bytes)));
        PhotoSaveStore.Finished finished = store.finish(handle);
        assertEquals(NAME, finished.name);
        assertEquals(MIME, finished.mime);
        assertEquals(bytes.length, finished.byteSize);
        store.discard(finished);
        assertEquals(0, fileCount(root));
    }

    // --- orphan sweep ------------------------------------------------------

    @Test
    public void sweepsOnlyOldPartFiles() throws Exception {
        File old = new File(root, "old.part");
        File fresh = new File(root, "fresh.part");
        File other = new File(root, "keep.txt");
        writeFile(old, 4);
        writeFile(fresh, 4);
        writeFile(other, 4);
        long now = System.currentTimeMillis();
        assertTrue(old.setLastModified(now - PhotoSaveStore.ORPHAN_MAX_AGE_MS - 60_000L));

        PhotoSaveStore.sweep(root, now);

        assertFalse(old.exists());
        assertTrue(fresh.exists());
        assertTrue(other.exists());
    }

    private static void writeFile(File file, int size) throws IOException {
        FileOutputStream output = new FileOutputStream(file);
        try {
            output.write(payload(size));
        } finally {
            output.close();
        }
    }
}
