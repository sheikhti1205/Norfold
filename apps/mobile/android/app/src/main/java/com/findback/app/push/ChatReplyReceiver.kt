package com.findback.app.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.RemoteInput
import com.findback.app.BuildConfig
import com.findback.app.R
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

/**
 * Receives the RemoteInput reply text from a chat notification and posts it to
 * the chat-reply Edge Function using the single-use token carried in the FCM
 * payload. Everything happens here, off the main thread via goAsync(), so a
 * cold process with no WebView still answers the shade.
 */
class ChatReplyReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_REPLY) return
        val results = RemoteInput.getResultsFromIntent(intent) ?: return
        val text = validReplyText(results.getCharSequence(KEY_REPLY_TEXT)?.toString()) ?: return
        val token = intent.getStringExtra(EXTRA_REPLY_TOKEN)?.takeIf { it.isNotBlank() } ?: return
        val notificationId = intent.getStringExtra(EXTRA_NOTIFICATION_ID)?.takeIf { it.isNotBlank() } ?: return
        val conversationId = intent.getStringExtra(EXTRA_CONVERSATION_ID).orEmpty()
        val tap = intent.getStringExtra(EXTRA_TAP).orEmpty()
        val sender = intent.getStringExtra(EXTRA_SENDER)

        val pendingResult = goAsync()
        Thread {
            try {
                val result = postReply(token, text)
                val message = when (val outcome = result.outcome) {
                    is ReplyOutcome.Sent -> context.getString(R.string.findback_reply_sent)
                    is ReplyOutcome.TooFast -> context.getString(
                        R.string.findback_reply_too_fast,
                        outcome.retryAfterSeconds,
                    )
                    is ReplyOutcome.DailyLimit -> context.getString(R.string.findback_reply_limit_reached)
                    is ReplyOutcome.Restricted -> context.getString(R.string.findback_reply_restricted)
                    is ReplyOutcome.Failed -> context.getString(R.string.findback_reply_failed)
                }
                NotificationPresenter(context).updateChatStatus(
                    notificationId = notificationId,
                    conversationId = conversationId,
                    tap = tap,
                    sender = sender,
                    text = message,
                    keepReply = result.retryable,
                    replyToken = token,
                )
            } catch (_: Exception) {
                // The reply may already be delivered; a failed repaint (for
                // example notifications just revoked) must not kill the process.
            } finally {
                pendingResult.finish()
            }
        }.start()
    }

    private fun postReply(token: String, text: String): ChatReplyResult {
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(BuildConfig.CHAT_REPLY_ENDPOINT).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 15_000
                readTimeout = 15_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
            val body = chatReplyRequestJson(token, text, UUID.randomUUID().toString())
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            // Only a refusal carries a reason worth reading; a success body is not.
            val error = if (status in 200..299) {
                null
            } else {
                connection.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
            }
            chatReplyOutcomeFor(
                status,
                replyReasonFrom(error),
                retryAfterSecondsFrom(connection.getHeaderField("retry-after")),
            )
        } catch (_: Exception) {
            ChatReplyResult(ReplyOutcome.Failed, retryable = true)
        } finally {
            connection?.disconnect()
        }
    }

    companion object {
        const val ACTION_REPLY = "com.findback.app.push.ACTION_CHAT_REPLY"
        const val KEY_REPLY_TEXT = "findback_chat_reply_text"
        const val EXTRA_REPLY_TOKEN = "chatReplyToken"
        const val EXTRA_NOTIFICATION_ID = "chatNotificationId"
        const val EXTRA_CONVERSATION_ID = "chatConversationId"
        const val EXTRA_SENDER = "chatSender"
        const val EXTRA_TAP = "chatTap"
    }
}
