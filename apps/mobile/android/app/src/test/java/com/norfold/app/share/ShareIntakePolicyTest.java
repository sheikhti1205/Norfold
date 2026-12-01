package com.norfold.app.share;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.norfold.app.file.ChatFileExportPolicy;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * JVM rules for the Android share-sheet intake. Everything here is pure Java:
 * no Android framework, no ContentResolver, no device. The Android side
 * (Intent reading, ContentResolver queries, the cache tree) is source-only in
 * this test run and stays UNVERIFIED until an authorized device/CI run.
 */
public class ShareIntakePolicyTest {

    private static final int MIB = 1024 * 1024;

    // --- intent shape ------------------------------------------------------

    @Test
    public void acceptsOnlyTheTwoShareActions() {
        assertTrue(ShareIntakePolicy.isShareAction("android.intent.action.SEND"));
        assertTrue(ShareIntakePolicy.isShareAction("android.intent.action.SEND_MULTIPLE"));
        assertFalse(ShareIntakePolicy.isShareAction("android.intent.action.VIEW"));
        assertFalse(ShareIntakePolicy.isShareAction("android.intent.action.MAIN"));
        assertFalse(ShareIntakePolicy.isShareAction(null));
    }

    @Test
    public void acceptsBothSingleAndMultipleStreams() {
        // One stream and a list arrive through the same collector, so the
        // policy only has to preserve order and identity.
        assertEquals(Collections.singletonList("content://media/1"),
            ShareIntakePolicy.dedupe(Collections.singletonList("content://media/1")));
        List<String> many = Arrays.asList(
            "content://media/1", "content://media/2", "content://media/3");
        assertEquals(many, ShareIntakePolicy.dedupe(many));
    }

    @Test
    public void aUriRepeatedInClipDataAndExtraStreamIsStagedOnce() {
        List<String> repeated = Arrays.asList(
            "content://media/1", "content://media/1", "content://media/1");
        assertEquals(Collections.singletonList("content://media/1"),
            ShareIntakePolicy.dedupe(repeated));
        // Order survives de-duplication: the payload index is the read index.
        assertEquals(Arrays.asList("content://media/2", "content://media/1"),
            ShareIntakePolicy.dedupe(Arrays.asList(
                "content://media/2", "content://media/1", "content://media/2")));
    }

    @Test
    public void blankUrisAreDroppedAndTheUriCountIsBounded() {
        assertEquals(Collections.emptyList(),
            ShareIntakePolicy.dedupe(Arrays.asList(null, "", "   ")));
        List<String> over = new ArrayList<>();
        for (int i = 0; i <= ShareIntakePolicy.MAX_DEDUPE_URIS + 5; i++) {
            over.add("content://media/" + i);
        }
        assertEquals(ShareIntakePolicy.MAX_DEDUPE_URIS, ShareIntakePolicy.dedupe(over).size());
        // Every extra URI beyond the item cap becomes a visible refusal, not a
        // silent drop: the count cap is enforced in the intake loop.
        assertFalse(ShareIntakePolicy.acceptsAnotherItem(ShareIntakePolicy.MAX_ITEMS));
    }

    @Test
    public void aTextOnlyShareCarriesItsTextAndNoItems() {
        // Chrome's "share a URL" is EXTRA_TEXT with no stream at all.
        assertEquals("https://example.com/report",
            ShareIntakePolicy.boundText("  https://example.com/report  "));
        assertTrue(ShareIntakePolicy.dedupe(Collections.emptyList()).isEmpty());
    }

    @Test
    public void sharedTextIsBoundedAndStrippedOfControlCharacters() {
        assertEquals("", ShareIntakePolicy.boundText(null));
        assertEquals("line one\nline two\tend",
            ShareIntakePolicy.boundText("line one\nline two\tend"));
        assertEquals("ab", ShareIntakePolicy.boundText("a\u0000b"));
        StringBuilder huge = new StringBuilder();
        for (int i = 0; i < ShareIntakePolicy.MAX_TEXT_CODE_POINTS + 500; i++) huge.append('x');
        assertEquals(ShareIntakePolicy.MAX_TEXT_CODE_POINTS,
            ShareIntakePolicy.boundText(huge.toString()).length());
    }

    // --- name resolution ---------------------------------------------------

    @Test
    public void theDisplayNameWinsThenThePathThenTheNeutralFallback() {
        assertEquals("Report final.pdf",
            ShareIntakePolicy.candidateName("Report final.pdf", "1234"));
        assertEquals("1234", ShareIntakePolicy.candidateName(null, "1234"));
        assertEquals("1234", ShareIntakePolicy.candidateName("   ", "1234"));
        assertEquals("", ShareIntakePolicy.candidateName(null, null));
        assertEquals("", ShareIntakePolicy.candidateName("", ""));

        // No name at all still produces a usable, non-identifying file name.
        ShareIntakePolicy.Decision unnamed = ShareIntakePolicy.decide("", null);
        assertTrue(unnamed.accepted);
        assertEquals("file", unnamed.name);
        assertEquals("application/octet-stream", unnamed.mime);
    }

    @Test
    public void separatorsAndTraversalInANameNeverSurvive() {
        ShareIntakePolicy.Decision traversal =
            ShareIntakePolicy.decide("../../etc/passwd", "text/plain");
        assertTrue(traversal.accepted);
        assertFalse(traversal.name.contains("/"));
        assertFalse(traversal.name.contains("\\"));
        assertEquals("text/plain", traversal.mime);
    }

    // --- types -------------------------------------------------------------

    @Test
    public void aKnownExtensionWinsOverALyingResolverMarker() {
        // The marker claims HTML; the name is a PDF. The name is the authority,
        // exactly as prepareFile documents for the export path.
        ShareIntakePolicy.Decision lying =
            ShareIntakePolicy.decide("report.pdf", "text/html");
        assertTrue(lying.accepted);
        assertEquals("application/pdf", lying.mime);

        ShareIntakePolicy.Decision octet =
            ShareIntakePolicy.decide("notes.txt", "application/octet-stream");
        assertTrue(octet.accepted);
        assertEquals("text/plain", octet.mime);
    }

    @Test
    public void anUnknownExtensionWithoutATypeTravelsAsOctetStream() {
        ShareIntakePolicy.Decision unknown =
            ShareIntakePolicy.decide("model.psd", "image/vnd.adobe.photoshop");
        assertTrue(unknown.accepted);
        assertEquals("application/octet-stream", unknown.mime);
        assertEquals("model.psd", unknown.name);
    }

    @Test
    public void aRefusedMimeWithoutASafeExtensionIsRefused() {
        for (String mime : ChatFileExportPolicy.refusedMimes()) {
            ShareIntakePolicy.Decision decision = ShareIntakePolicy.decide("attachment", mime);
            assertFalse(mime, decision.accepted);
            assertEquals(mime, ShareIntakePolicy.REASON_REFUSED_TYPE, decision.reason);
        }
    }

    @Test
    public void aRefusedExtensionIsRefusedBeforeAnyByteIsRead() {
        for (String extension : ChatFileExportPolicy.refusedExtensions()) {
            ShareIntakePolicy.Decision decision =
                ShareIntakePolicy.decide("payload." + extension, null);
            assertFalse(extension, decision.accepted);
            assertEquals(extension, ShareIntakePolicy.REASON_REFUSED_TYPE, decision.reason);
        }
        assertFalse(ShareIntakePolicy.decide("SETUP.EXE", "application/octet-stream").accepted);
    }

    @Test
    public void anAllowlistedMimeIsKept() {
        ShareIntakePolicy.Decision pdf =
            ShareIntakePolicy.decide("scan", "application/pdf");
        assertTrue(pdf.accepted);
        assertEquals("application/pdf", pdf.mime);
    }

    // --- sizes -------------------------------------------------------------

    @Test
    public void exactlyTwentyMebibytesIsAcceptedOneByteMoreIsNot() {
        long cap = ShareIntakePolicy.MAX_ITEM_BYTES;
        assertEquals(20L * MIB, cap);

        // Stream the cap in 64 KiB reads: every chunk is admitted.
        long copied = 0L;
        int chunk = 64 * 1024;
        while (copied < cap) {
            int read = (int) Math.min(chunk, cap - copied);
            assertNull(ShareIntakePolicy.itemChunkRefusal(copied, read));
            copied += read;
        }
        assertEquals(cap, copied);

        // The very next byte is over the cap.
        assertEquals(ShareIntakePolicy.REASON_TOO_LARGE,
            ShareIntakePolicy.itemChunkRefusal(copied, 1));
        // A single over-cap read is refused at once.
        assertEquals(ShareIntakePolicy.REASON_TOO_LARGE,
            ShareIntakePolicy.itemChunkRefusal(cap - 1, 2));
    }

    @Test
    public void zeroByteItemsAreRefusedAsEmpty() {
        assertEquals(ShareIntakePolicy.REASON_EMPTY, ShareIntakePolicy.emptyRefusal(0L));
        assertEquals(ShareIntakePolicy.REASON_EMPTY, ShareIntakePolicy.emptyRefusal(-1L));
        assertNull(ShareIntakePolicy.emptyRefusal(1L));
    }

    @Test
    public void theWholeIntakeIsCappedIndependentlyOfTheItems() {
        long total = ShareIntakePolicy.MAX_TOTAL_BYTES;
        assertNull(ShareIntakePolicy.totalChunkRefusal(total - 1, 1));
        assertEquals(ShareIntakePolicy.REASON_LIMIT,
            ShareIntakePolicy.totalChunkRefusal(total, 1));
        // Two full-size items are exactly the budget; a third cannot start.
        assertEquals(2L * ShareIntakePolicy.MAX_ITEM_BYTES, total);
    }

    @Test
    public void theItemCountIsBounded() {
        assertTrue(ShareIntakePolicy.acceptsAnotherItem(0));
        assertTrue(ShareIntakePolicy.acceptsAnotherItem(ShareIntakePolicy.MAX_ITEMS - 1));
        assertFalse(ShareIntakePolicy.acceptsAnotherItem(ShareIntakePolicy.MAX_ITEMS));
        assertFalse(ShareIntakePolicy.acceptsAnotherItem(-1));
    }

    // --- chunked bridge reads ---------------------------------------------

    @Test
    public void aReadWindowMustBeBoundedAndInsideTheItem() {
        assertTrue(ShareIntakePolicy.isReadableRange(1024, 0, 1024));
        assertTrue(ShareIntakePolicy.isReadableRange(1024, 512, 512));
        assertFalse(ShareIntakePolicy.isReadableRange(1024, 512, 513));
        assertFalse(ShareIntakePolicy.isReadableRange(1024, -1, 1));
        assertFalse(ShareIntakePolicy.isReadableRange(1024, 0, 0));
        assertFalse(ShareIntakePolicy.isReadableRange(0, 0, 1));
        assertFalse(ShareIntakePolicy.isReadableRange(
            2048, 0, ShareIntakePolicy.MAX_CHUNK_BYTES + 1));
        assertTrue(ShareIntakePolicy.isReadableRange(
            ShareIntakePolicy.MAX_CHUNK_BYTES, 0, ShareIntakePolicy.MAX_CHUNK_BYTES));
    }

    @Test
    public void aTokenIsACanonicalUuidOnly() {
        assertTrue(ShareIntakePolicy.isToken("11111111-1111-4111-8111-111111111111"));
        assertFalse(ShareIntakePolicy.isToken(null));
        assertFalse(ShareIntakePolicy.isToken(""));
        assertFalse(ShareIntakePolicy.isToken("../../cache"));
        assertFalse(ShareIntakePolicy.isToken("/data/user/0/com.norfold.app/cache"));
        assertFalse(ShareIntakePolicy.isToken("11111111-1111-4111-8111-11111111111"));
    }

    @Test
    public void onlyContentUrisAreReadableUnderAShareGrant() {
        assertTrue(ShareIntakePolicy.isSupportedScheme("content"));
        assertFalse(ShareIntakePolicy.isSupportedScheme("file"));
        assertFalse(ShareIntakePolicy.isSupportedScheme("http"));
        assertFalse(ShareIntakePolicy.isSupportedScheme(null));
    }

    @Test
    public void theNeutralMimeIsTheExportFallback() {
        assertEquals(ChatFileExportPolicy.OCTET_STREAM, ShareIntakePolicy.DEFAULT_MIME);
        assertNotNull(ShareIntakePolicy.decide("file", null).mime);
    }
}
