package com.norfold.app.update

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class AppUpdateRequestTest {
    private val digest = "ab".repeat(32)
    private fun installed() = InstalledApp("com.norfold.app", 101079, "beta", "arm64-v8a", 35, setOf(digest))

    /**
     * The live 0.17.0 -> 0.17.1 payload, parsed from JSON text so `org.json`
     * yields an `Integer` for 101080 exactly as the WebView bridge does. The
     * regression: the old plugin passed that Integer to `PluginCall.getLong`,
     * which accepts only a `Long`, so every real download was rejected as
     * `metadata` before policy validation could run.
     */
    private val live = """
        {"releaseId":"v0.17.1","artifact":{"url":"https://github.com/sheikhti1205/Norfold/releases/download/v0.17.1/app-arm64-v8a.apk",
        "bytes":58982797,"sha256":"$digest","packageName":"com.norfold.app","signingChannel":"beta",
        "signerSha256":"$digest","abis":["arm64-v8a"],"minSdk":24,"targetSdk":36},
        "expectedVersionCode":101080,"expectedVersionName":"0.17.1"}
    """.trimIndent()

    private fun parse(payload: String = live): UpdateSpec {
        val root = JSONObject(payload)
        return AppUpdateRequest.spec(root.getJSONObject("artifact"), root)
    }

    private fun rejected(block: () -> Unit): String = try {
        block(); fail("accepted a payload that should be rejected"); ""
    } catch (error: UpdateRejected) { error.code }

    private fun rejects(payload: String): String = rejected { parse(payload) }

    @Test fun livePayloadParsesAndPassesPolicy() {
        val spec = parse()
        assertEquals("v0.17.1", spec.releaseId)
        assertEquals(101080L, spec.versionCode)
        assertEquals("0.17.1", spec.versionName)
        assertEquals(58982797L, spec.bytes)
        assertEquals(setOf("arm64-v8a"), spec.abis)
        assertEquals(24, spec.minSdk)
        assertEquals(36, spec.targetSdk)
        AppUpdatePolicy.validate(spec, installed())
    }

    @Test fun valuesAboveIntMaxStayLong() {
        val root = JSONObject(live)
        root.getJSONObject("artifact").put("bytes", 3_000_000_000L)
        root.put("expectedVersionCode", 2_000_000_000L)
        val spec = AppUpdateRequest.spec(root.getJSONObject("artifact"), root)
        assertEquals(3_000_000_000L, spec.bytes)
        assertEquals(2_000_000_000L, spec.versionCode)
    }

    @Test fun numericStringsAreAccepted() {
        val root = JSONObject(live)
        root.getJSONObject("artifact").put("bytes", "58982797").put("minSdk", "24")
        root.put("expectedVersionCode", "101080")
        val spec = AppUpdateRequest.spec(root.getJSONObject("artifact"), root)
        assertEquals(58982797L, spec.bytes)
        assertEquals(24, spec.minSdk)
        assertEquals(101080L, spec.versionCode)
    }

    @Test fun everyFieldIsRequired() {
        val top = listOf("releaseId", "expectedVersionCode", "expectedVersionName")
        val nested = listOf("url", "bytes", "sha256", "packageName", "signingChannel", "signerSha256",
            "abis", "minSdk", "targetSdk")
        (top + nested).forEach { field ->
            val root = JSONObject(live)
            val owner = if (field in top) root else root.getJSONObject("artifact")
            assertTrue("$field was not present", owner.remove(field) != null)
            assertEquals(field, "metadata", rejects(root.toString()))
        }
    }

    @Test fun fractionalNumberIsRejected() {
        val root = JSONObject(live)
        root.getJSONObject("artifact").put("bytes", 58982797.5)
        assertEquals("metadata", rejects(root.toString()))
    }

    @Test fun abisMustBeAnArrayOfStrings() {
        val single = JSONObject(live)
        single.getJSONObject("artifact").put("abis", "arm64-v8a")
        assertEquals("metadata", rejects(single.toString()))
        val numeric = JSONObject(live)
        numeric.getJSONObject("artifact").put("abis", JSONArray().put(7))
        assertEquals("metadata", rejects(numeric.toString()))
    }

    @Test fun emptyAbisParsesButPolicyReportsCompatibility() {
        val root = JSONObject(live)
        root.getJSONObject("artifact").put("abis", JSONArray())
        val spec = AppUpdateRequest.spec(root.getJSONObject("artifact"), root)
        assertTrue(spec.abis.isEmpty())
        assertEquals("compatibility", rejected { AppUpdatePolicy.validate(spec, installed()) })
    }

    @Test fun wrongExpectedVersionCodeTypeIsRejected() {
        val root = JSONObject(live)
        root.put("expectedVersionCode", true)
        assertEquals("metadata", rejects(root.toString()))
    }
}
