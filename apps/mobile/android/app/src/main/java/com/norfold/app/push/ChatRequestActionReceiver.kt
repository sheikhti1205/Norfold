package com.norfold.app.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.norfold.app.BuildConfig
import com.norfold.app.R
import java.net.HttpURLConnection
import java.net.URL

/**
 * Answers a chat notification's Accept/Decline action without opening Norfold.
 * The request's single-use token and expected epoch travel in the action
 * intent; the POST happens here, off the main thread via goAsync(), so a cold
 * process with no WebView can still answer from the shade.
 *
 * The endpoint posts to [BuildConfig.CHAT_REPLY_ENDPOINT], never to an
 * `actionUrl` carried in the payload: the server's URL is not an authority.
 */
class ChatRequestActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = when (intent.action) {
            ACTION_ACCEPT -> ACTION_VALUE_ACCEPT
            ACTION_DECLINE -> ACTION_VALUE_DECLINE
            else -> return
        }
        val token = intent.getStringExtra(EXTRA_REQUEST_TOKEN)?.takeIf { it.isNotBlank() } ?: return
        val expectedEpoch = intent.getStringExtra(EXTRA_EXPECTED_EPOCH)?.takeIf { it.isNotBlank() } ?: return
        val notificationId = intent.getStringExtra(EXTRA_NOTIFICATION_ID)?.takeIf { it.isNotBlank() } ?: return
        val conversationId = intent.getStringExtra(EXTRA_CONVERSATION_ID).orEmpty()
        val tap = intent.getStringExtra(EXTRA_TAP).orEmpty()
        val sender = intent.getStringExtra(EXTRA_SENDER)

        val pendingResult = goAsync()
        Thread {
            try {
                val (status, reason) = postAction(token, action, expectedEpoch)
                val message = context.getString(
                    when {
                        status in 200..299 && action == ACTION_VALUE_ACCEPT ->
                            R.string.norfold_chat_request_accepted
                        status in 200..299 -> R.string.norfold_chat_request_declined
                        // Both refusals are answers, not retries: the request was
                        // already answered or has been replaced.
                        status == 409 && reason == "used" -> R.string.norfold_chat_request_answered
                        status == 409 && reason == "stale" -> R.string.norfold_chat_request_gone
                        else -> R.string.norfold_chat_request_failed
                    },
                )
                NotificationPresenter(context).updateChatStatus(
                    notificationId = notificationId,
                    conversationId = conversationId,
                    tap = tap,
                    sender = sender,
                    text = message,
                    keepReply = false,
                    replyToken = null,
                )
            } catch (_: Exception) {
                // The action may already be delivered; a failed repaint (for
                // example notifications just revoked) must not kill the process.
            } finally {
                pendingResult.finish()
            }
        }.start()
    }

    private fun postAction(token: String, action: String, expectedEpoch: String): Pair<Int, String?> {
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(BuildConfig.CHAT_REPLY_ENDPOINT).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 15_000
                readTimeout = 15_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
            val body = chatRequestActionJson(token, action, expectedEpoch)
            connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            // Only a refusal carries a reason worth reading; a success body is not.
            val error = if (status in 200..299) {
                null
            } else {
                connection.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
            }
            status to replyReasonFrom(error)
        } catch (_: Exception) {
            // A status outside every real HTTP range marks a transport failure,
            // so the caller shows the generic outcome rather than a refusal.
            -1 to null
        } finally {
            connection?.disconnect()
        }
    }

    companion object {
        const val ACTION_ACCEPT = "com.norfold.app.push.ACTION_CHAT_REQUEST_ACCEPT"
        const val ACTION_DECLINE = "com.norfold.app.push.ACTION_CHAT_REQUEST_DECLINE"
        const val EXTRA_REQUEST_TOKEN = "chatRequestActionToken"
        const val EXTRA_EXPECTED_EPOCH = "chatRequestExpectedEpoch"
        const val EXTRA_NOTIFICATION_ID = "chatNotificationId"
        const val EXTRA_CONVERSATION_ID = "chatConversationId"
        const val EXTRA_SENDER = "chatSender"
        const val EXTRA_TAP = "chatTap"

        private const val ACTION_VALUE_ACCEPT = "ACCEPT"
        private const val ACTION_VALUE_DECLINE = "DECLINE"
    }
}
