package com.crackrammer.omnireader

import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ActionMode
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var readerWebView: WebView? = null
  private var pendingBack = false
  private var pendingOAuthCallbackUri: String? = null
  private var currentTheme: String = "light"
  private var readerActive: Boolean = false
  private var volumeKeyPagingEnabled: Boolean = false
  private var suppressSystemSelectionMenu: Boolean = true
  private var systemStatusBarVisible: Boolean = true
  private var lastStatusBarCssPx: Int = 0
  private var lastCutoutTopCssPx: Int = 0
  private var lastNavBottomCssPx: Int = 0
  private var lastSafeLeftCssPx: Int = 0
  private var lastSafeRightCssPx: Int = 0
  private var lastVolumeDispatchMs: Long = 0L
  @Volatile private var isTrustedOrigin: Boolean = false
  private val mainHandler = Handler(Looper.getMainLooper())

  private fun isTrustedAppOrigin(rawUrl: String?): Boolean {
    if (rawUrl.isNullOrBlank()) return false
    val parsed = try {
      android.net.Uri.parse(rawUrl)
    } catch (_: RuntimeException) {
      return false
    }
    val scheme = parsed.scheme?.lowercase() ?: return false
    val host = parsed.host?.lowercase() ?: return false
    if (scheme == "tauri" && host == "localhost") return true
    if ((scheme == "http" || scheme == "https") && host == "tauri.localhost") return true
    if (BuildConfig.DEBUG && scheme == "http" && (host == "localhost" || host == "127.0.0.1")) {
      return true
    }
    return false
  }

  private fun refreshTrustedOriginOnMainThread(): Boolean {
    val trusted = isTrustedAppOrigin(readerWebView?.url)
    isTrustedOrigin = trusted
    return trusted
  }

  private fun isWebViewOnTrustedOriginFast(): Boolean {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      return refreshTrustedOriginOnMainThread()
    }
    // Navigation guard blocks all non-trusted top-level origins at the WebView boundary;
    // refresh the cached flag asynchronously so @JavascriptInterface reads never stall the JS thread.
    val cached = isTrustedOrigin
    mainHandler.post { refreshTrustedOriginOnMainThread() }
    return cached
  }

  private inner class AndroidBridge {
    @JavascriptInterface
    fun setSystemBarTheme(theme: String?) {
      val normalized = theme?.trim()?.lowercase()?.ifEmpty { "light" } ?: "light"
      mainHandler.post {
        if (!refreshTrustedOriginOnMainThread()) return@post
        applySystemBarTheme(normalized)
      }
    }

    @JavascriptInterface
    fun setReaderActive(active: Boolean) {
      mainHandler.post {
        if (!refreshTrustedOriginOnMainThread()) return@post
        readerActive = active
        if (!active) {
          applyScreenBrightness(-1f)
          applySystemStatusBarVisible(true)
        }
        readerWebView?.let { syncWebViewSafeAreaVars(it) }
        val content = findViewById<View>(android.R.id.content)
        content?.let { ViewCompat.requestApplyInsets(it) }
      }
    }

    @JavascriptInterface
    fun setVolumeKeyPaging(enabled: Boolean) {
      mainHandler.post {
        if (!refreshTrustedOriginOnMainThread()) return@post
        volumeKeyPagingEnabled = enabled
      }
    }

    @JavascriptInterface
    fun setScreenBrightness(level: Float) {
      mainHandler.post {
        if (!refreshTrustedOriginOnMainThread()) return@post
        applyScreenBrightness(level)
      }
    }

    @JavascriptInterface
    fun setSystemStatusBarVisible(visible: Boolean) {
      mainHandler.post {
        if (!refreshTrustedOriginOnMainThread()) return@post
        applySystemStatusBarVisible(visible)
      }
    }

    @JavascriptInterface
    fun setSuppressSystemSelectionMenu(suppress: Boolean) {
      mainHandler.post {
        if (!refreshTrustedOriginOnMainThread()) return@post
        suppressSystemSelectionMenu = suppress
      }
    }

    @JavascriptInterface
    fun getBatteryInfo(): String {
      if (!isWebViewOnTrustedOriginFast()) return ""
      return try {
        val intent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val rawLevel = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val rawScale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val level = if (rawLevel >= 0 && rawScale > 0) {
          ((rawLevel * 100f) / rawScale).toInt().coerceIn(0, 100)
        } else {
          val bm = getSystemService(BATTERY_SERVICE) as? BatteryManager
          bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)?.takeIf { it in 0..100 } ?: -1
        }
        if (level < 0) return ""
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
          status == BatteryManager.BATTERY_STATUS_FULL
        JSONObject()
          .put("level", level)
          .put("charging", charging)
          .toString()
      } catch (_: RuntimeException) {
        ""
      }
    }
  }

  private fun isColorDark(color: Int): Boolean {
    val r = Color.red(color) / 255.0
    val g = Color.green(color) / 255.0
    val b = Color.blue(color) / 255.0
    val luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
    return luminance < 0.45
  }

  private fun applySystemBarTheme(theme: String) {
    currentTheme = theme
    val surfaceColor = when (theme) {
      "dark" -> Color.parseColor("#1c1f1d")
      "forest" -> Color.parseColor("#141615")
      "oled" -> Color.parseColor("#000000")
      "sepia" -> Color.parseColor("#f4ecd8")
      "sage" -> Color.parseColor("#e5efe4")
      "mist" -> Color.parseColor("#eceff2")
      "paper" -> Color.parseColor("#f7f5f0")
      "light" -> Color.parseColor("#fffefb")
      else -> try {
        if (theme.startsWith("#")) Color.parseColor(theme) else Color.parseColor("#f7f5f0")
      } catch (_: IllegalArgumentException) {
        Color.parseColor("#f7f5f0")
      }
    }
    val isDark = isColorDark(surfaceColor)
    try {
      val content = findViewById<View>(android.R.id.content)
      content?.setBackgroundColor(surfaceColor)
      window.decorView.setBackgroundColor(surfaceColor)
      val controller = WindowCompat.getInsetsController(window, window.decorView)
      controller.isAppearanceLightStatusBars = !isDark
      controller.isAppearanceLightNavigationBars = !isDark
    } catch (_: RuntimeException) {
      // Ignore if window is tearing down
    }
  }

  private fun applyScreenBrightness(level: Float) {
    try {
      val attrs = window.attributes
      attrs.screenBrightness = if (level < 0f) {
        WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
      } else {
        level.coerceIn(0.02f, 1.0f)
      }
      window.attributes = attrs
    } catch (_: RuntimeException) {
      // Ignore if window is detached
    }
  }

  private fun applySystemStatusBarVisible(visible: Boolean) {
    systemStatusBarVisible = visible
    try {
      val controller = WindowCompat.getInsetsController(window, window.decorView)
      controller.systemBarsBehavior =
        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      if (visible) {
        controller.show(WindowInsetsCompat.Type.statusBars())
      } else {
        controller.hide(WindowInsetsCompat.Type.statusBars())
      }
      val content = findViewById<View>(android.R.id.content)
      content?.let { ViewCompat.requestApplyInsets(it) }
    } catch (_: RuntimeException) {
      // Ignore if window is tearing down
    }
  }

  override fun onActionModeStarted(mode: ActionMode?) {
    super.onActionModeStarted(mode)
    if (readerActive && suppressSystemSelectionMenu && mode != null) {
      // Keep native selection handles active while clearing system Copy/Share/WebSearch menu items
      // so OmniReader's custom highlight toolbar is never obstructed.
      try {
        mode.menu?.clear()
        mainHandler.post {
          try {
            mode.menu?.clear()
          } catch (_: RuntimeException) {
            // Mode already ended
          }
        }
      } catch (_: RuntimeException) {
        // Ignore OEM ActionMode quirks
      }
    }
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (readerActive && volumeKeyPagingEnabled) {
      val keyCode = event.keyCode
      if (keyCode == KeyEvent.KEYCODE_VOLUME_UP || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) {
        if (event.action == KeyEvent.ACTION_DOWN) {
          val now = System.currentTimeMillis()
          if (event.repeatCount == 0 || now - lastVolumeDispatchMs >= 260L) {
            lastVolumeDispatchMs = now
            val dir = if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) "up" else "down"
            try {
              readerWebView?.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('omnireader-volume-key', { detail: '$dir' }))",
                null
              )
            } catch (_: RuntimeException) {
              // Ignore if WebView unavailable
            }
          }
        }
        return true
      }
    }
    return super.dispatchKeyEvent(event)
  }

  private fun syncWebViewSafeAreaVars(webView: WebView) {
    val navBottom = if (readerActive) lastNavBottomCssPx else 0
    val overlayTop = if (readerActive) lastStatusBarCssPx else 0
    val overlayBottom = if (readerActive) lastNavBottomCssPx else 0
    val safeLeft = if (readerActive) lastSafeLeftCssPx else 0
    val safeRight = if (readerActive) lastSafeRightCssPx else 0
    val script = """
      (function() {
        var s = document.documentElement && document.documentElement.style;
        if (!s) return;
        s.setProperty('--android-safe-top', '0px');
        s.setProperty('--android-safe-bottom', '0px');
        s.setProperty('--android-safe-left', '0px');
        s.setProperty('--android-safe-right', '0px');
        s.setProperty('--android-status-bar-height', '${lastStatusBarCssPx}px');
        s.setProperty('--android-cutout-top', '${lastCutoutTopCssPx}px');
        s.setProperty('--android-nav-bottom', '${navBottom}px');
        s.setProperty('--android-reader-overlay-top', '${overlayTop}px');
        s.setProperty('--android-reader-overlay-bottom', '${overlayBottom}px');
        s.setProperty('--android-reader-safe-left', '${safeLeft}px');
        s.setProperty('--android-reader-safe-right', '${safeRight}px');
      })();
    """.trimIndent()
    try {
      webView.evaluateJavascript(script, null)
    } catch (_: RuntimeException) {
      // Ignore if WebView not ready yet
    }
  }

  private fun captureOAuthIntent(intent: Intent?) {
    val data = intent?.data ?: return
    if (data.scheme != "omnireader" || data.host != "auth" || data.path != "/callback") return
    val uri = data.toString()
    pendingOAuthCallbackUri = uri
    val webView = readerWebView ?: return
    dispatchOAuthCallback(webView, uri, scheduleReplay = true)
  }

  private fun dispatchOAuthCallback(webView: WebView, uri: String, scheduleReplay: Boolean) {
    if (isTrustedAppOrigin(webView.url)) {
      val quoted = JSONObject.quote(uri)
      val script = """
        (function() {
          if (window.__OMNIREADER_OAUTH_CONSUMED && window.__OMNIREADER_LAST_OAUTH_URI === $quoted) {
            return 'consumed';
          }
          window.__OMNIREADER_LAST_OAUTH_URI = $quoted;
          window.__OMNIREADER_PENDING_OAUTH_URI = $quoted;
          window.dispatchEvent(new CustomEvent('omnireader-oauth-callback', { detail: $quoted }));
          return window.__OMNIREADER_OAUTH_CONSUMED ? 'consumed' : 'buffered';
        })();
      """.trimIndent()

      try {
        webView.evaluateJavascript(script) { result ->
          if (result == "\"consumed\"") {
            if (pendingOAuthCallbackUri == uri) {
              pendingOAuthCallbackUri = null
            }
          }
        }
      } catch (_: RuntimeException) {
        // WebView not ready yet; replay schedule will deliver once page finishes mounting.
      }
    }

    if (scheduleReplay) {
      val delays = longArrayOf(350L, 1000L, 2500L)
      for (delay in delays) {
        mainHandler.postDelayed({
          val activeWebView = readerWebView ?: return@postDelayed
          if (pendingOAuthCallbackUri == uri) {
            dispatchOAuthCallback(activeWebView, uri, scheduleReplay = false)
          }
        }, delay)
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      window.attributes.layoutInDisplayCutoutMode =
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      window.attributes.layoutInDisplayCutoutMode =
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
      window.isStatusBarContrastEnforced = false
    }
    captureOAuthIntent(intent)
    applySystemBarTheme(currentTheme)

    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsetsIgnoringVisibility(WindowInsetsCompat.Type.systemBars())
      val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
      val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
      val density = resources.displayMetrics.density.coerceAtLeast(1f)
      val statusCss = kotlin.math.ceil(maxOf(bars.top, cutout.top) / density).toInt()
      val cutoutCss = kotlin.math.ceil(cutout.top / density).toInt()
      val navBottomCss = kotlin.math.ceil(bars.bottom / density).toInt()
      val leftCss = kotlin.math.ceil(maxOf(bars.left, cutout.left) / density).toInt()
      val rightCss = kotlin.math.ceil(maxOf(bars.right, cutout.right) / density).toInt()
      if (
        statusCss != lastStatusBarCssPx ||
        cutoutCss != lastCutoutTopCssPx ||
        navBottomCss != lastNavBottomCssPx ||
        leftCss != lastSafeLeftCssPx ||
        rightCss != lastSafeRightCssPx
      ) {
        lastStatusBarCssPx = statusCss
        lastCutoutTopCssPx = cutoutCss
        lastNavBottomCssPx = navBottomCss
        lastSafeLeftCssPx = leftCss
        lastSafeRightCssPx = rightCss
        readerWebView?.let { syncWebViewSafeAreaVars(it) }
      }
      if (readerActive) {
        // Full-bleed edge-to-edge reading: WebView fills 100% behind display cutout & gesture bar
        // so background color, custom wallpaper, eye-care tint, and dim overlay cover every pixel
        // with zero color seams and zero WebView resize when toggling Zen <-> Menu.
        view.setPadding(0, 0, 0, keyboard.bottom)
      } else {
        view.setPadding(
          maxOf(bars.left, cutout.left),
          maxOf(bars.top, cutout.top),
          maxOf(bars.right, cutout.right),
          maxOf(bars.bottom, keyboard.bottom)
        )
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (pendingBack) return
        val webView = readerWebView
        if (webView == null) {
          defaultBack()
          return
        }
        pendingBack = true
        try {
          webView.evaluateJavascript(
            "window.dispatchEvent(new Event('omnireader-back', {cancelable: true}))"
          ) { unhandled ->
            pendingBack = false
            if (unhandled != "false") defaultBack()
          }
        } catch (_: RuntimeException) {
          pendingBack = false
          defaultBack()
        }
      }

      private fun defaultBack() {
        if (isFinishing || isDestroyed) return
        isEnabled = false
        onBackPressedDispatcher.onBackPressed()
        isEnabled = true
      }
    })
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    captureOAuthIntent(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    readerWebView = webView
    isTrustedOrigin = isTrustedAppOrigin(webView.url)
    webView.addJavascriptInterface(AndroidBridge(), "OmniReaderAndroid")
    syncWebViewSafeAreaVars(webView)
    mainHandler.postDelayed({
      refreshTrustedOriginOnMainThread()
      readerWebView?.let { syncWebViewSafeAreaVars(it) }
    }, 400L)
    pendingOAuthCallbackUri?.let { uri ->
      dispatchOAuthCallback(webView, uri, scheduleReplay = true)
    }
  }

  override fun onResume() {
    super.onResume()
    refreshTrustedOriginOnMainThread()
    try {
      readerWebView?.evaluateJavascript(
        "window.dispatchEvent(new Event('omnireader-resume'))", null
      )
    } catch (_: RuntimeException) {
      // The WebView may not be ready on the first resume.
    }
  }

  override fun onPause() {
    try {
      readerWebView?.evaluateJavascript(
        "window.dispatchEvent(new Event('omnireader-pause'))", null
      )
    } catch (_: RuntimeException) {
      // Keep lifecycle transition safe
    } finally {
      super.onPause()
    }
  }

  override fun onDestroy() {
    mainHandler.removeCallbacksAndMessages(null)
    isTrustedOrigin = false
    readerWebView?.removeJavascriptInterface("OmniReaderAndroid")
    readerWebView = null
    super.onDestroy()
  }
}
