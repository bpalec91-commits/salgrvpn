package io.nekohasekai.sfa

import android.annotation.SuppressLint
import android.content.Intent
import android.net.VpnService
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity

class SalgrActivity : AppCompatActivity() {
    private lateinit var backend: SalgrBackend
    private lateinit var webView: WebView

    private val vpnPermission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        backend.vpnPermissionGranted = VpnService.prepare(this) == null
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
            webViewClient = WebViewClient()
            webChromeClient = WebChromeClient()
            addJavascriptInterface(Bridge(), "SalgrAndroid")
            loadUrl("file:///android_asset/index.html")
        }
        setContentView(webView)
        requestVpnPermissionIfNeeded()
    }

    private fun requestVpnPermissionIfNeeded() {
        val intent: Intent? = VpnService.prepare(this)
        backend.vpnPermissionGranted = intent == null
        if (intent != null) vpnPermission.launch(intent)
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
}