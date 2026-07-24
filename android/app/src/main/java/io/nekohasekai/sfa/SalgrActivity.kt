package io.nekohasekai.sfa

import android.annotation.SuppressLint
import android.content.Intent
import android.net.VpnService
import android.net.Uri
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity

class SalgrActivity : AppCompatActivity() {
    private lateinit var backend: SalgrBackend
    private lateinit var webView: WebView
    private var vpnPermissionRequested = false

    private val vpnPermission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == RESULT_OK) {
            backend.vpnPermissionGranted = true
        } else {
            vpnPermissionRequested = false
            backend.vpnPermissionGranted = false
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        backend = SalgrBackend(this)
        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = false
            webViewClient = AssetWebViewClient()
            webChromeClient = WebChromeClient()
            addJavascriptInterface(Bridge(), "SalgrAndroid")
            loadUrl("$ASSET_ORIGIN/index.html")
        }
        setContentView(webView)
    }

    private fun requestVpnPermissionIfNeeded() {
        if (vpnPermissionRequested) return
        val intent: Intent? = VpnService.prepare(this)
        backend.vpnPermissionGranted = intent == null
        if (intent != null) {
            vpnPermissionRequested = true
            vpnPermission.launch(intent)
        }
    }

    private inner class AssetWebViewClient : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val uri = request.url
            if (uri.scheme != "https" || uri.host != ASSET_HOST) return null
            val assetPath = uri.path.orEmpty().removePrefix("/").ifBlank { "index.html" }
            return runCatching {
                WebResourceResponse(
                    mimeType(assetPath),
                    "UTF-8",
                    assets.open(assetPath),
                )
            }.getOrNull()
        }

        override fun onPageFinished(view: WebView, url: String) {
            super.onPageFinished(view, url)
            if (url == "$ASSET_ORIGIN/index.html") requestVpnPermissionIfNeeded()
        }
    }

    override fun onDestroy() {
        backend.close()
        webView.destroy()
        super.onDestroy()
    }

    inner class Bridge {
        @JavascriptInterface
        fun request(path: String, method: String, body: String): String = backend.request(path, method, body)
    }

    private fun mimeType(path: String): String = when (Uri.parse(path).lastPathSegment?.substringAfterLast('.', "")) {
        "html" -> "text/html"
        "js" -> "application/javascript"
        "css" -> "text/css"
        "json" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        else -> "application/octet-stream"
    }

    private companion object {
        const val ASSET_HOST = "appassets.androidplatform.net"
        const val ASSET_ORIGIN = "https://$ASSET_HOST"
    }
}