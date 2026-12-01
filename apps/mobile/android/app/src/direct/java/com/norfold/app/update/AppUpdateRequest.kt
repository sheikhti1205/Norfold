package com.norfold.app.update

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal

/**
 * Reads the untrusted `startDownload` payload straight from JSON.
 *
 * Capacitor's `PluginCall.getLong`/`getInt` return a value only for a `Long`/
 * `Integer` instance, while the WebView bridge hands every small JavaScript
 * number over as an `Integer`; reading `expectedVersionCode` through
 * `getLong` therefore always produced `null` and rejected a valid download as
 * `metadata`. Nothing here uses the typed getters: a number is any JSON
 * number or numeric string, parsed exactly, and a malformed payload is
 * `metadata` rather than a retryable transport failure.
 */
internal object AppUpdateRequest {
    fun spec(artifact: JSONObject, data: JSONObject): UpdateSpec {
        val releaseId = text(data, "releaseId").takeIf { AppUpdatePolicy.releaseId(it) }
            ?: throw UpdateRejected("metadata")
        return UpdateSpec(releaseId, text(artifact, "url"), number(artifact, "bytes"), text(artifact, "sha256"),
            text(artifact, "packageName"), text(artifact, "signingChannel"), text(artifact, "signerSha256"),
            abis(artifact), integer(artifact, "minSdk"), integer(artifact, "targetSdk"),
            number(data, "expectedVersionCode"), text(data, "expectedVersionName"))
    }

    private fun text(value: JSONObject, key: String) =
        (value.opt(key) as? String)?.takeIf { it.isNotBlank() } ?: throw UpdateRejected("metadata")

    /** Exact integer only: a fractional, non-finite, or out-of-range value is `metadata`. */
    private fun number(value: JSONObject, key: String): Long {
        val raw = value.opt(key) ?: throw UpdateRejected("metadata")
        val decimal = when (raw) {
            is String -> raw.trim().takeIf { it.isNotEmpty() }?.let {
                try { BigDecimal(it) } catch (_: NumberFormatException) { null }
            }
            is Number -> try { BigDecimal(raw.toString()) } catch (_: NumberFormatException) { null }
            else -> null
        } ?: throw UpdateRejected("metadata")
        // NaN/Infinity have no BigDecimal text form; longValueExact rejects a
        // fractional remainder and anything outside the Long range.
        return try { decimal.longValueExact() } catch (_: ArithmeticException) { throw UpdateRejected("metadata") }
    }

    private fun integer(value: JSONObject, key: String): Int {
        val parsed = number(value, key)
        if (parsed < Int.MIN_VALUE || parsed > Int.MAX_VALUE) throw UpdateRejected("metadata")
        return parsed.toInt()
    }

    /** An empty list is a policy question ([AppUpdatePolicy] -> compatibility), not a parse error. */
    private fun abis(value: JSONObject): Set<String> {
        val array = value.opt("abis") as? JSONArray ?: throw UpdateRejected("metadata")
        return (0 until array.length()).map { index ->
            array.opt(index) as? String ?: throw UpdateRejected("metadata")
        }.toSet()
    }
}
