package com.norfold.app.push

import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import com.norfold.app.MainActivity
import com.norfold.app.R

/**
 * Builds and posts the system notification for a data-only FCM message. Kept
 * behind one class so the reply action wiring lives in a single place.
 */
class NotificationPresenter(private val context: Context) {

    /**
     * A message request. The asker's bounded display name is the title; the
     * message itself is never shown because the server does not send it for a
     * request. `VISIBILITY_PRIVATE` is left for Android to honour the user's
     * lock-screen setting: no neutral public copy is built here.
     */
    fun showChatRequest(push: ChatPushData, tap: String) {
        if (!notificationsAllowed()) return
        PushChannels.ensureCreated(context)
        val title = boundedSingleLine(push.sender, ChatPushData.MAX_SENDER_LENGTH)
            ?: context.getString(R.string.norfold_chat_request_title)
        val builder = NotificationCompat.Builder(context, PushChannels.CHAT_REQUESTS)
            .setSmallIcon(R.drawable.ic_stat_norfold)
            .setContentTitle(title)
            .setContentText(context.getString(R.string.norfold_chat_request_body))
            .setContentIntent(chatTapIntent(tap))
            .setAutoCancel(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        if (push.canAnswerRequest) {
            builder.addAction(
                chatRequestAction(
                    push = push,
                    tap = tap,
                    action = ChatRequestActionReceiver.ACTION_ACCEPT,
                    label = R.string.norfold_chat_request_accept,
                ),
            )
            builder.addAction(
                chatRequestAction(
                    push = push,
                    tap = tap,
                    action = ChatRequestActionReceiver.ACTION_DECLINE,
                    label = R.string.norfold_chat_request_decline,
                ),
            )
        }
        NotificationManagerCompat.from(context).notify("chat:" + push.notificationId, 0, builder.build())
    }

    /**
     * A message in a connected conversation. The sender and preview are
     * untrusted server input that `ChatPushData` already bounded; the public
     * (lock-screen) copy deliberately repeats neither. The tap capability
     * routes to the conversation once the authenticated session is ready.
     */
    fun showChatMessage(push: ChatPushData, tap: String) {
        if (!notificationsAllowed()) return
        PushChannels.ensureCreated(context)
        val pending = chatTapIntent(tap)
        val content = chatNotificationContent(
            sender = push.sender,
            preview = push.preview,
            fallbackTitle = context.getString(R.string.norfold_chat_message_title),
            fallbackBody = context.getString(R.string.norfold_chat_message_body),
            appName = context.getString(R.string.app_name),
            privateBody = context.getString(R.string.norfold_chat_private_body),
        )
        val builder = baseChatMessage(content.title, content.body, pending)
            .setStyle(NotificationCompat.BigTextStyle().bigText(content.body))
            .setPublicVersion(publicVersion(pending, content))
        val replyToken = push.replyToken
        if (push.canReply && replyToken != null) {
            builder.addAction(
                chatReplyAction(
                    notificationId = push.notificationId,
                    conversationId = push.conversationId,
                    sender = content.title,
                    replyToken = replyToken,
                    tap = tap,
                ),
            )
        }
        val manager = NotificationManagerCompat.from(context)
        manager.notify("chat:" + push.notificationId, 0, builder.build())
        manager.notify(CHAT_SUMMARY_TAG, CHAT_SUMMARY_ID, summary())
    }

    fun show(push: PushData) {
        if (!notificationsAllowed()) return
        PushChannels.ensureCreated(context)
        val manager = NotificationManagerCompat.from(context)
        manager.notify(PushData.notificationIdFor(push), build(push))
    }

    /**
     * Replaces the notification body after an inline reply succeeds/fails.
     * `keepReply` retains the RemoteInput action so a transient failure leaves
     * the user a one-tap retry instead of stranding the reply.
     */
    fun updateStatus(push: PushData, text: String, keepReply: Boolean = false) {
        if (!notificationsAllowed()) return
        PushChannels.ensureCreated(context)
        val pending = contentIntent(push)
        val builder = NotificationCompat.Builder(context, PushChannels.channelIdFor(push.type))
            .setSmallIcon(R.drawable.ic_stat_norfold)
            .setContentTitle(push.title)
            .setContentText(text)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(reportPublicVersion(push, pending))
        if (keepReply && push.canReply) builder.addAction(replyAction(push))
        NotificationManagerCompat.from(context).notify(PushData.notificationIdFor(push), builder.build())
    }

    /**
     * Replaces the body of one chat notification after an inline reply. The tap
     * target is kept in every case; `keepReply` leaves the action only when the
     * same token can still succeed.
     *
     * A completion can land after a read or an account switch. Repainting then
     * would put back a notification the user already cleared, so this only
     * updates a wake that is still presented for the account this process is
     * bound to; otherwise the reply outcome is dropped with the notification.
     */
    fun updateChatStatus(
        notificationId: String,
        conversationId: String,
        tap: String,
        sender: String?,
        text: String,
        keepReply: Boolean,
        replyToken: String?,
    ) {
        if (!notificationsAllowed()) return
        if (!ChatPushState.isPresented(context, notificationId)) return
        PushChannels.ensureCreated(context)
        val title = boundedSingleLine(sender, ChatPushData.MAX_SENDER_LENGTH)
            ?: context.getString(R.string.norfold_chat_message_title)
        val builder = baseChatMessage(title, text, chatTapIntent(tap)).setSilent(true)
        if (keepReply && replyToken != null) {
            builder.addAction(
                chatReplyAction(notificationId, conversationId, title, replyToken, tap),
            )
        }
        val manager = NotificationManagerCompat.from(context)
        manager.notify("chat:" + notificationId, 0, builder.build())
        manager.notify(CHAT_SUMMARY_TAG, CHAT_SUMMARY_ID, summary())
    }

    private fun baseChatMessage(
        title: String,
        body: String,
        pending: PendingIntent,
    ): NotificationCompat.Builder = NotificationCompat.Builder(context, PushChannels.CHAT_MESSAGES)
        .setSmallIcon(R.drawable.ic_stat_norfold)
        .setContentTitle(title)
        .setContentText(body)
        .setContentIntent(pending)
        .setAutoCancel(true)
        .setOnlyAlertOnce(true)
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setGroup(CHAT_GROUP)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)

    /**
     * What a locked device may render: the app and a neutral label. Never the
     * sender, and never a line of the message.
     */
    private fun publicVersion(pending: PendingIntent, content: ChatNotificationContent): Notification =
        NotificationCompat.Builder(context, PushChannels.CHAT_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_norfold)
            .setContentTitle(content.publicTitle)
            .setContentText(content.publicBody)
            .setContentIntent(pending)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()

    /** Group header: says that chat arrived, never who or what. */
    private fun summary(): Notification =
        NotificationCompat.Builder(context, PushChannels.CHAT_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_norfold)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(context.getString(R.string.norfold_chat_group_summary))
            .setGroup(CHAT_GROUP)
            .setGroupSummary(true)
            .setAutoCancel(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .build()

    private fun chatTapIntent(tap: String): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            action = ChatPushState.ACTION_TAP
            data = Uri.Builder().scheme("norfold-chat").authority("tap").appendPath(tap).build()
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return PendingIntent.getActivity(context, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    /**
     * Inline reply for one connected message. The tap capability travels with
     * it so the receiver can repost the notification still tappable after the
     * outcome.
     */
    private fun chatReplyAction(
        notificationId: String,
        conversationId: String,
        sender: String?,
        replyToken: String,
        tap: String,
    ): NotificationCompat.Action {
        val intent = Intent(context, ChatReplyReceiver::class.java).apply {
            action = ChatReplyReceiver.ACTION_REPLY
            data = Uri.parse("norfold://chat-reply/$notificationId")
            putExtra(ChatReplyReceiver.EXTRA_REPLY_TOKEN, replyToken)
            putExtra(ChatReplyReceiver.EXTRA_NOTIFICATION_ID, notificationId)
            putExtra(ChatReplyReceiver.EXTRA_CONVERSATION_ID, conversationId)
            putExtra(ChatReplyReceiver.EXTRA_SENDER, sender)
            putExtra(ChatReplyReceiver.EXTRA_TAP, tap)
        }
        // RemoteInput needs a mutable PendingIntent on API 31+.
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        val pending = PendingIntent.getBroadcast(context, notificationId.hashCode(), intent, flags)
        val remoteInput = RemoteInput.Builder(ChatReplyReceiver.KEY_REPLY_TEXT)
            .setLabel(context.getString(R.string.norfold_reply_label))
            .build()
        return NotificationCompat.Action.Builder(
            R.drawable.ic_stat_norfold,
            context.getString(R.string.norfold_reply_label),
            pending,
        )
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(true)
            .build()
    }

    /**
     * One Accept/Decline action for a request. The action and a per-action
     * request code keep the two broadcast PendingIntents distinct, and the
     * token/epoch travel with it so the receiver can answer off the main thread.
     */
    private fun chatRequestAction(
        push: ChatPushData,
        tap: String,
        action: String,
        label: Int,
    ): NotificationCompat.Action {
        val intent = Intent(context, ChatRequestActionReceiver::class.java).apply {
            this.action = action
            data = Uri.parse("norfold://chat-request/${push.notificationId}/$action")
            putExtra(ChatRequestActionReceiver.EXTRA_REQUEST_TOKEN, push.requestActionToken)
            putExtra(ChatRequestActionReceiver.EXTRA_EXPECTED_EPOCH, push.expectedEpoch)
            putExtra(ChatRequestActionReceiver.EXTRA_NOTIFICATION_ID, push.notificationId)
            putExtra(ChatRequestActionReceiver.EXTRA_CONVERSATION_ID, push.conversationId)
            putExtra(ChatRequestActionReceiver.EXTRA_SENDER, push.sender)
            putExtra(ChatRequestActionReceiver.EXTRA_TAP, tap)
        }
        val pending = PendingIntent.getBroadcast(
            context,
            (push.notificationId + action).hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Action.Builder(
            R.drawable.ic_stat_norfold,
            context.getString(label),
            pending,
        ).build()
    }

    private fun build(push: PushData): Notification {
        val pending = contentIntent(push)
        val builder = NotificationCompat.Builder(context, PushChannels.channelIdFor(push.type))
            .setSmallIcon(R.drawable.ic_stat_norfold)
            .setContentTitle(push.title)
            .setContentText(push.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(push.body))
            .setAutoCancel(true)
            .setContentIntent(pending)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(reportPublicVersion(push, pending))
        if (push.canReply) builder.addAction(replyAction(push))
        return builder.build()
    }

    /**
     * What a locked device may render for a report notification: the app and a
     * neutral line, never the actor, the comment or the report title. The tap
     * target is kept so unlocking still opens the report.
     */
    private fun reportPublicVersion(push: PushData, pending: PendingIntent): Notification =
        NotificationCompat.Builder(context, PushChannels.channelIdFor(push.type))
            .setSmallIcon(R.drawable.ic_stat_norfold)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(context.getString(R.string.norfold_report_public_body))
            .setContentIntent(pending)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()

    private fun replyAction(push: PushData): NotificationCompat.Action {
        val intent = Intent(context, ReplyReceiver::class.java).apply {
            action = ReplyReceiver.ACTION_REPLY
            data = Uri.parse("norfold://reply/${push.notificationId}")
            putExtra(ReplyReceiver.EXTRA_REPLY_TOKEN, push.replyToken)
            putExtra(ReplyReceiver.EXTRA_POST_ID, push.postId)
            putExtra(ReplyReceiver.EXTRA_URL, push.url)
            putExtra(ReplyReceiver.EXTRA_COMMENT_ID, push.commentId)
            putExtra(ReplyReceiver.EXTRA_NOTIFICATION_ID, push.notificationId)
        }
        // RemoteInput needs a mutable PendingIntent on API 31+.
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
        val pending = PendingIntent.getBroadcast(context, PushData.notificationIdFor(push), intent, flags)
        val remoteInput = RemoteInput.Builder(ReplyReceiver.KEY_REPLY_TEXT)
            .setLabel(context.getString(R.string.norfold_reply_label))
            .build()
        return NotificationCompat.Action.Builder(
            R.drawable.ic_stat_norfold,
            context.getString(R.string.norfold_reply_label),
            pending,
        )
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(true)
            .build()
    }

    private fun contentIntent(push: PushData): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(push.url), context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getActivity(context, PushData.notificationIdFor(push), intent, flags)
    }

    private fun notificationsAllowed(): Boolean = PushChannels.notificationsAllowed(context)

    companion object {
        /** One Norfold stack for every chat message. */
        const val CHAT_GROUP = "norfold.chat"

        /**
         * Stable identity for the group summary: its own tag and id, so no
         * per-message id can collide with it and `chat:` prefix scans stay
         * about real messages.
         */
        const val CHAT_SUMMARY_TAG = "norfold.chat.summary"
        const val CHAT_SUMMARY_ID = 0x43484154
    }
}
