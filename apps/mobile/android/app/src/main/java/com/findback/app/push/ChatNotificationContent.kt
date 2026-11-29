package com.findback.app.push

/**
 * What one chat notification says, including the version a locked device may
 * render. Kept as a pure function of (sender, preview, strings) so the copy
 * rule is exercised on the JVM instead of through Android framework objects.
 */
data class ChatNotificationContent(
    val title: String,
    val body: String,
    val publicTitle: String,
    val publicBody: String,
)

/**
 * Title and body come from the push when the server supplied them, otherwise
 * from the existing generic copy. The public (lock-screen) version never
 * carries either: only the app name and a neutral label.
 */
fun chatNotificationContent(
    sender: String?,
    preview: String?,
    fallbackTitle: String,
    fallbackBody: String,
    appName: String,
    privateBody: String,
): ChatNotificationContent = ChatNotificationContent(
    title = sender?.takeIf { it.isNotBlank() } ?: fallbackTitle,
    body = preview?.takeIf { it.isNotBlank() } ?: fallbackBody,
    publicTitle = appName,
    publicBody = privateBody,
)
