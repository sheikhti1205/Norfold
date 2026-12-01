package com.norfold.app;

import com.norfold.app.LocationServicesPlugin;
import com.norfold.app.map.NorfoldMapPlugin;
import com.norfold.app.GoogleAuthPlugin;
import com.norfold.app.DriveAuthPlugin;
import com.norfold.app.NorfoldNotificationsPlugin;
import com.norfold.app.shortlink.ShortLinkResolverPlugin;
import com.norfold.app.download.ModelDownloadPlugin;
import com.norfold.app.needle.NorfoldNeedle;
import com.norfold.app.vlm.NorfoldDiagPlugin;
import com.norfold.app.vlm.EmbeddingPlugin;
import com.norfold.app.OpenRouterKeyPlugin;
import com.getcapacitor.BridgeActivity;
import com.norfold.app.media.NorfoldMediaPlugin;
import com.norfold.app.file.NorfoldFileExportPlugin;
import com.norfold.app.messaging.NorfoldMessagingSqlitePlugin;
import com.norfold.app.messaging.NorfoldDeviceIdentityPlugin;
import com.norfold.app.push.ChatPushState;
import android.content.Intent;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.Window;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

public class MainActivity extends BridgeActivity {
    private View immersiveDecor;
    private ViewTreeObserver.OnGlobalLayoutListener immersiveReapply;
    private boolean lastImeVisible;
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        // Capture before BridgeActivity forwards launch data to plugins. Cold
        // taps stay in private storage until the JS session actually rehydrates.
        captureChatIntent(getIntent());
        registerPlugin(ShortLinkResolverPlugin.class);
        registerPlugin(NorfoldDiagPlugin.class);
        registerPlugin(ModelDownloadPlugin.class);
        // Distribution facts (BuildConfig.SELF_UPDATE_ENABLED) for the web layer.
        registerPlugin(DistributionPlugin.class);
        // Direct builds register the self-updater; Play builds have a no-op
        // registrar and no update engine in the compiled source set.
        UpdateRegistrar.register(this);
        registerPlugin(NorfoldNeedle.class);
        registerPlugin(OpenRouterKeyPlugin.class);
        registerPlugin(EmbeddingPlugin.class);
        registerPlugin(LocationServicesPlugin.class);
        registerPlugin(NorfoldMapPlugin.class);
        registerPlugin(GoogleAuthPlugin.class);
        registerPlugin(DriveAuthPlugin.class);
        registerPlugin(NorfoldNotificationsPlugin.class);
        registerPlugin(NorfoldMediaPlugin.class);
        registerPlugin(NorfoldFileExportPlugin.class);
        registerPlugin(NorfoldMessagingSqlitePlugin.class);
        registerPlugin(NorfoldDeviceIdentityPlugin.class);
        registerPlugin(SystemColorsPlugin.class);
        registerPlugin(DataEpochPlugin.class);
        // Read-only IME state for the editor rail: the adjusting window reports
        // equal layout and visual heights with the keyboard up, so JS cannot
        // detect it. This plugin only reads WindowInsetsCompat; it installs no
        // insets listener of its own.
        registerPlugin(ImeInsetsPlugin.class);
        super.onCreate(savedInstanceState);
        // Draw under both bars and hide them. A swipe from an edge reveals
        // them transiently; they never pin. Re-applied after focus and IME
        // changes because a dialog or the keyboard can restore them.
        applyImmersiveMode();
        observeImeForReapply();
        if (savedInstanceState != null && savedInstanceState.getBundle("norfoldMediaRequest") != null) {
            mediaPlugin().restoreMediaRequestState(savedInstanceState.getBundle("norfoldMediaRequest"));
        }
    }
    /**
     * BridgeActivity inflates Capacitor's library layout first; the app-owned
     * layout replaces it here so Bridge.Builder.create() finds this app's
     * KeyboardMediaWebView at the canonical @id/webview and wires the bridge to
     * it. Nothing else about the activity changes.
     */
    @Override
    protected void load() {
        setContentView(R.layout.activity_main);
        super.load();
    }
    @Override
    public void onNewIntent(Intent intent) {
        boolean chat = ChatPushState.ACTION_TAP.equals(intent.getAction());
        boolean captured = captureChatIntent(intent);
        Intent safe = chat ? new Intent(this, MainActivity.class).setAction(Intent.ACTION_MAIN) : intent;
        setIntent(safe);
        super.onNewIntent(safe);
        if (captured && getBridge() != null && getBridge().getPlugin("NorfoldNotifications") != null) {
            ((NorfoldNotificationsPlugin) getBridge().getPlugin("NorfoldNotifications").getInstance()).chatTapAvailable();
        }
    }
    private boolean captureChatIntent(Intent intent) {
        if (intent == null || !ChatPushState.ACTION_TAP.equals(intent.getAction())) return false;
        boolean captured = false;
        try { captured = ChatPushState.capture(this, intent); } catch (Exception ignored) { /* fail closed */ }
        // Never allow even a forged chat Intent to enter the public-link or
        // Capacitor push-action paths. Only our private pending record is used.
        setIntent(new Intent(this, MainActivity.class).setAction(Intent.ACTION_MAIN));
        return captured;
    }
    /**
     * Foreground loss withdraws keyboard insertion immediately, before the
     * WebView is asked to re-render: the IME may hold an editor session that
     * the JS page can no longer supervise.
     */
    @Override
    public void onPause() {
        super.onPause();
        if (getBridge() == null || getBridge().getPlugin("NorfoldMedia") == null) return;
        ((NorfoldMediaPlugin) getBridge().getPlugin("NorfoldMedia").getInstance()).onHostPaused();
    }
    @Override public void onSaveInstanceState(android.os.Bundle outState) {
        android.os.Bundle media = mediaPlugin().saveMediaRequestState();
        if (media != null) outState.putBundle("norfoldMediaRequest", media);
        super.onSaveInstanceState(outState);
    }
    private NorfoldMediaPlugin mediaPlugin() {
        return (NorfoldMediaPlugin) getBridge().getPlugin("NorfoldMedia").getInstance();
    }
    /**
     * Dialogs, permission prompts and the sign-in activity take window focus
     * and can restore the bars while we are away. Hide again only once the
     * activity owns the window, so an open prompt is never fought.
     */
    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyImmersiveMode();
    }
    @Override
    protected void onDestroy() {
        if (immersiveDecor != null && immersiveReapply != null) {
            ViewTreeObserver observer = immersiveDecor.getViewTreeObserver();
            if (observer.isAlive()) observer.removeOnGlobalLayoutListener(immersiveReapply);
        }
        immersiveDecor = null;
        immersiveReapply = null;
        super.onDestroy();
    }
    /**
     * Edge-to-edge with both system bars hidden. The transient behaviour is
     * what makes an edge swipe a short reveal rather than a pin, and it is why
     * this helper is safe to call repeatedly: hiding an already-hidden bar is a
     * no-op.
     */
    private void applyImmersiveMode() {
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }
    /**
     * Some devices restore the navigation bar when the keyboard closes. A
     * layout pass is the only signal that does not require intercepting insets,
     * so re-hide on the visible -> hidden IME edge only. A transient edge-swipe
     * reveal never changes IME visibility and is therefore left alone.
     */
    private void observeImeForReapply() {
        immersiveDecor = getWindow().getDecorView();
        WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(immersiveDecor);
        lastImeVisible = insets != null && insets.isVisible(WindowInsetsCompat.Type.ime());
        immersiveReapply = () -> {
            WindowInsetsCompat current = ViewCompat.getRootWindowInsets(immersiveDecor);
            if (current == null) return;
            boolean visible = current.isVisible(WindowInsetsCompat.Type.ime());
            if (lastImeVisible && !visible) applyImmersiveMode();
            lastImeVisible = visible;
        };
        immersiveDecor.getViewTreeObserver().addOnGlobalLayoutListener(immersiveReapply);
    }
}
