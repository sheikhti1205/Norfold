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
import com.norfold.app.share.NorfoldShareTargetPlugin;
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
        registerPlugin(NorfoldShareTargetPlugin.class);
        registerPlugin(SystemColorsPlugin.class);
        registerPlugin(NorfoldSystemBarsPlugin.class);
        registerPlugin(DataEpochPlugin.class);
        // Read-only IME state for the editor rail: the adjusting window reports
        // equal layout and visual heights with the keyboard up, so JS cannot
        // detect it. This plugin only reads WindowInsetsCompat; it installs no
        // insets listener of its own.
        registerPlugin(ImeInsetsPlugin.class);
        // Apply the stored system-bar choice before BridgeActivity lays out
        // content so the first frame already has the right window mode.
        applySystemBars();
        super.onCreate(savedInstanceState);
        // The packaged config disables the WebView DevTools attach point for
        // every build. Debug and signeddev builds still need it for device
        // diagnosis, so it is re-enabled here only where BuildConfig.DEBUG is
        // true. This runs after the bridge is created, so it wins over the
        // config value Capacitor applied during super.onCreate.
        if (BuildConfig.DEBUG) {
            android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        }
        // A cold start from the share sheet carried the payload in the launch
        // intent. The plugin is registered above and the bridge now exists, so
        // the transient read grant can be copied while the activity is alive.
        if (captureShareIntent(getIntent())) {
            setIntent(new Intent(this, MainActivity.class).setAction(Intent.ACTION_MAIN));
        }
        // Re-apply after BridgeActivity replaced the content view. Immersive
        // mode draws under both bars and hides them behind a transient swipe;
        // the non-immersive mode lets the system lay the WebView out between
        // the bars. Re-applied after focus and IME changes because a dialog or
        // the keyboard can restore them.
        applySystemBars();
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
        // A share handed to the running singleTask activity arrives here. Copy
        // it while the sender's transient URI grant is still valid, then keep
        // the activity's intent truthful for any later re-entry.
        if (!chat && captureShareIntent(intent)) {
            safe = new Intent(this, MainActivity.class).setAction(Intent.ACTION_MAIN);
        }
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
     * Hands a share-sheet Intent to the share plugin while the sender's
     * transient read grant is still live. Returns true when the payload was
     * queued for intake; the caller then replaces the launch Intent with a
     * plain MAIN Intent so a configuration change cannot replay the same files.
     *
     * <p>Nothing here interprets the share: names, types, caps and refusals
     * belong to the plugin and its pure policy. A failure to reach the plugin
     * stages nothing rather than half-reading a grant.
     */
    private boolean captureShareIntent(Intent intent) {
        if (intent == null || getBridge() == null) return false;
        if (getBridge().getPlugin("NorfoldShareTarget") == null) return false;
        try {
            return ((NorfoldShareTargetPlugin) getBridge().getPlugin("NorfoldShareTarget").getInstance())
                    .capture(intent);
        } catch (RuntimeException refused) {
            return false;
        }
    }
    /**
     * The Play build asks Google Play for its update here: Play can resume an
     * interrupted immediate update once the activity is resumed, and the flow
     * needs a window to attach to. The direct build's registrar is a no-op.
     */
    @Override
    public void onResume() {
        super.onResume();
        UpdateRegistrar.onResume(this);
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
        if (hasFocus) applySystemBars();
    }
    @Override
    public void onDestroy() {
        // The Play build's in-app-update launcher is bound to this activity's
        // registry; drop it with the activity. A no-op for the direct build.
        UpdateRegistrar.release(this);
        if (immersiveDecor != null && immersiveReapply != null) {
            ViewTreeObserver observer = immersiveDecor.getViewTreeObserver();
            if (observer.isAlive()) observer.removeOnGlobalLayoutListener(immersiveReapply);
        }
        immersiveDecor = null;
        immersiveReapply = null;
        super.onDestroy();
    }
    /** The SystemBars plugin saved a new choice: apply it on the UI thread. */
    void reapplySystemBars() {
        if (isFinishing() || isDestroyed()) return;
        runOnUiThread(this::applySystemBars);
    }
    /**
     * One owner for the window mode and the bar-icon appearance, read from the
     * native preference each time.
     *
     * Immersive: draw under both bars and hide them. The transient behaviour is
     * what makes an edge swipe a short reveal rather than a pin, and hiding an
     * already-hidden bar is a no-op, so this is safe to call repeatedly.
     *
     * Not immersive: show both bars with the default (pinning) behaviour. Up to
     * Android 14 the decor-fit flag asks the system to lay the WebView out
     * between the bars. On Android 15 with targetSdk 35 that flag is ignored and
     * the page still draws edge-to-edge, so the CSS `env(safe-area-inset-*)`
     * values are what keeps content clear there. Neither mode adds native
     * padding, so CSS remains the sole inset provider and the two modes can
     * never double-inset.
     *
     * Icon appearance follows the resolved app theme in both modes: on a light
     * surface Android's default white icons would be invisible, and on Android
     * 15+ the bar background is the app surface because the decor fit is
     * ignored. Applying it while the bars are hidden is harmless and is correct
     * the instant they are shown or transiently revealed. The value is stored
     * natively, so the first frame is correct before JS runs.
     */
    private void applySystemBars() {
        Window window = getWindow();
        WindowInsetsControllerCompat controller =
                WindowCompat.getInsetsController(window, window.getDecorView());
        boolean darkBackground = NorfoldSystemBarsPlugin.readDarkBackground(this);
        controller.setAppearanceLightStatusBars(!darkBackground);
        controller.setAppearanceLightNavigationBars(!darkBackground);
        if (NorfoldSystemBarsPlugin.readImmersive(this)) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            controller.setSystemBarsBehavior(
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            controller.hide(WindowInsetsCompat.Type.systemBars());
        } else {
            WindowCompat.setDecorFitsSystemWindows(window, true);
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_DEFAULT);
            controller.show(WindowInsetsCompat.Type.systemBars());
        }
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
            if (lastImeVisible && !visible) applySystemBars();
            lastImeVisible = visible;
        };
        immersiveDecor.getViewTreeObserver().addOnGlobalLayoutListener(immersiveReapply);
    }
}
