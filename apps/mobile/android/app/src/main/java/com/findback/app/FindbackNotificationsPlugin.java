package com.findback.app;

import android.content.Intent;
import android.provider.Settings;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.findback.app.push.ChatPushData;
import com.findback.app.push.ChatPushState;
import com.findback.app.push.PushPresence;
import com.google.firebase.FirebaseOptions;

import java.util.ArrayList;
import java.util.List;

/**
 * Opens the OS-level Norfold notification settings so a user who denied the
 * Android 13+ permission can re-enable it. The in-app inbox never depends on
 * this; it is purely a recovery path from the notification settings UI.
 */
@CapacitorPlugin(name = "FindbackNotifications")
public class FindbackNotificationsPlugin extends Plugin {
    /**
     * Whether this build carries a usable Firebase Android client config.
     *
     * A build without google-services.json never initialises FirebaseApp, and
     * every FirebaseMessaging call then throws IllegalStateException. Capacitor
     * rethrows plugin exceptions on its handler thread (Bridge.java:856), so the
     * process dies before any JS catch can run. JS asks this first and never
     * calls register()/unregister() when the answer is false.
     *
     * Reads the generated string resources rather than FirebaseApp.getApps():
     * the app list is populated by an async startup provider, so it can still be
     * empty during the first seconds of a correctly configured launch.
     */
    @PluginMethod
    public void isPushConfigured(PluginCall call) {
        JSObject result = new JSObject();
        boolean configured;
        try {
            configured = FirebaseOptions.fromResource(getContext()) != null;
        } catch (Exception error) {
            // Fail closed: an unreadable config would crash on the first
            // FirebaseMessaging call, and a crash is worse than inert push.
            configured = false;
        }
        result.put("configured", configured);
        call.resolve(result);
    }

    @PluginMethod
    public void setChatAccount(PluginCall call) {
        String account = call.getString("accountId");
        if (account != null && !account.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) {
            call.reject("Invalid notification account");
            return;
        }
        try {
            ChatPushState.bind(getContext(), account);
            call.resolve();
        } catch (Exception error) { call.reject("Notification account could not be saved"); }
    }

    /**
     * The conversations JS can actually see right now: the router's thread and
     * any open dock window, with a modal layer over them removing both.
     *
     * The FCM service cannot read the WebView from its own thread, so this is
     * the only presence signal it trusts when deciding whether an incoming chat
     * is already on screen. An absent, empty or malformed report means "no
     * specific screen", which presents the notification instead of hiding it.
     *
     * Presence only: reaching a conversation says what is visible, never what
     * was read. Dismissal follows the read path below, so entering a screen
     * cannot clear a notification for a message nobody has seen yet.
     */
    @PluginMethod
    public void setVisibleChats(PluginCall call) {
        JSArray ids = call.getArray("conversationIds");
        List<String> reported = new ArrayList<>();
        if (ids != null) {
            for (int index = 0; index < ids.length(); index++) {
                // A malformed slot reports nothing of its own; the rest stand.
                try { reported.add(ids.getString(index)); } catch (Exception ignored) { }
            }
        }
        JSArray stored = new JSArray();
        for (String id : PushPresence.setVisible(reported)) stored.put(id);
        call.resolve(new JSObject().put("conversationIds", stored));
    }

    /**
     * The chat notifications the device still holds for one conversation: wake
     * id, conversation and, when the server named it, the wake's message. No
     * sender, body, reply token or message metadata crosses this bridge.
     *
     * The screen decides whether that conversation is caught up, because only
     * it knows the unread state after the read commit.
     */
    @PluginMethod
    public void presentedChatNotifications(PluginCall call) {
        String account = call.getString("accountId");
        String conversation = call.getString("conversationId");
        if (account == null || conversation == null) {
            call.reject("Notification account and conversation required");
            return;
        }
        JSArray notifications = new JSArray();
        try {
            for (ChatPushState.PresentedChatNotification entry
                : ChatPushState.presented(getContext(), account, conversation)) {
                JSObject item = new JSObject()
                    .put("notificationId", entry.getNotificationId())
                    .put("conversationId", entry.getConversationId());
                // Omitted rather than null: a wake from an older server names no
                // message, and JS must be able to tell "absent" from "empty".
                String messageId = entry.getMessageId();
                if (messageId != null) item.put("messageId", messageId);
                notifications.put(item);
            }
            call.resolve(new JSObject().put("notifications", notifications));
        } catch (Exception error) { call.reject("Notifications could not be read"); }
    }

    /**
     * Cancels exactly the notifications the read path named.
     *
     * The caller names a conversation's wakes only while that conversation has
     * nothing unread after the commit; a conversation with unread is never
     * named, so its notification survives no matter when it arrived. Wakes this
     * account does not own are ignored rather than cancelled.
     */
    @PluginMethod
    public void dismissChatNotifications(PluginCall call) {
        String account = call.getString("accountId");
        JSArray ids = call.getArray("notificationIds");
        if (account == null || ids == null) {
            call.reject("Notification account and ids required");
            return;
        }
        List<String> wakes = new ArrayList<>();
        for (int index = 0; index < ids.length(); index++) {
            // A malformed slot clears nothing; it must not fail the whole read.
            try { wakes.add(ids.getString(index)); } catch (Exception ignored) { }
        }
        try {
            call.resolve(new JSObject().put("cleared", ChatPushState.dismiss(getContext(), account, wakes)));
        } catch (Exception error) { call.reject("Notifications could not be cleared"); }
    }

    @PluginMethod
    public void takeChatTap(PluginCall call) {
        String account = call.getString("accountId");
        if (account == null) { call.reject("Notification account required"); return; }
        try {
            ChatPushData tap = ChatPushState.take(getContext(), account);
            JSObject result = new JSObject();
            if (tap != null) {
                JSObject data = new JSObject();
                data.put("type", tap.getType());
                data.put("recipientId", tap.getRecipientId());
                data.put("conversationId", tap.getConversationId());
                data.put("notificationId", tap.getNotificationId());
                result.put("data", data);
            }
            call.resolve(result);
        } catch (Exception error) { call.reject("Notification action unavailable"); }
    }

    public void chatTapAvailable() { notifyListeners("chatTapAvailable", new JSObject()); }

    @PluginMethod
    public void acknowledgeChatTap(PluginCall call) {
        String account = call.getString("accountId");
        String wake = call.getString("notificationId");
        if (account == null || wake == null) { call.reject("Notification action required"); return; }
        try {
            ChatPushState.acknowledge(getContext(), account, wake);
            call.resolve();
        } catch (Exception error) { call.reject("Notification action could not be saved"); }
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        getContext().startActivity(intent);
        call.resolve();
    }
}
