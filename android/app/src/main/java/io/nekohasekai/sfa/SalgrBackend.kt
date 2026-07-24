package io.nekohasekai.sfa

import android.content.Context
import android.net.Uri
import android.net.VpnService
import android.util.Base64
import io.nekohasekai.libbox.Libbox
import io.nekohasekai.sfa.bg.BoxService
import io.nekohasekai.sfa.database.Profile
import io.nekohasekai.sfa.database.ProfileManager
import io.nekohasekai.sfa.database.Settings
import io.nekohasekai.sfa.database.TypedProfile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.security.MessageDigest
import java.util.Date
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min

/** Android implementation of the same small REST contract used by the desktop UI. */
class SalgrBackend(private val context: Context) : Closeable {
    private val preferences = context.getSharedPreferences("salgr-state-v1", Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()
    private val lock = Any()
    private var state: JSONObject = loadState()
    @Volatile var vpnPermissionGranted = false

    fun request(path: String, method: String, body: String): String = try {
        val data = synchronized(lock) { route(path, method.uppercase(), body) }
        JSONObject().put("ok", true).put("data", data).toString()
    } catch (error: Throwable) {
        JSONObject().put("ok", false).put("error", error.message ?: error.javaClass.simpleName).toString()
    }

    private fun route(path: String, method: String, body: String): Any = when {
        path == "/api/state" -> state
        path == "/api/settings" && method == "POST" -> updateSettings(JSONObject(body))
        path == "/api/subscriptions" && method == "POST" -> addSubscription(JSONObject(body))
        path == "/api/configs" && method == "POST" -> addSingleConfig(JSONObject(body))
        Regex("/api/subscriptions/[^/]+/refresh").matches(path) -> refreshSubscription(path.split('/')[3])
        Regex("/api/subscriptions/[^/]+").matches(path) && method == "PATCH" -> patchSubscription(path.split('/')[3], JSONObject(body))
        path == "/api/vpn/start" -> startVpn(JSONObject(body).getString("configId"))
        path == "/api/vpn/stop" -> stopVpn()
        path == "/api/tests/fast" -> startTest("fast", JSONObject(body).getString("subscriptionId"))
        path == "/api/tests/slow" -> startTest("slow", JSONObject(body).getString("subscriptionId"))
        else -> throw IllegalArgumentException("Unsupported Android API: $method $path")
    }

    private fun defaults() = JSONObject().apply {
        put("connected", false)
        put("connectedConfigId", JSONObject.NULL)
        put("subscriptions", JSONArray())
        put("configs", JSONArray())
        put("logs", JSONArray())
        put("testReports", JSONArray())
        put("settings", JSONObject().apply {
            put("updateMinutes", 60); put("maxConcurrent", 8)
            put("autoFastTest", true); put("autoSlowTest", false); put("autoSwitchBest", true)
            put("deletionThreshold", 25); put("locationRecalcKm", 100)
            put("quickTestDeadlineSeconds", 300); put("quickPingSeconds", 30); put("testTrafficLimitMb", 500)
        })
    }

    private fun loadState(): JSONObject = try {
        JSONObject(preferences.getString("json", null) ?: defaults().toString())
    } catch (_: Exception) { defaults() }

    private fun persist() { preferences.edit().putString("json", state.toString()).apply() }

    private fun updateSettings(input: JSONObject): JSONObject {
        val settings = state.getJSONObject("settings")
        input.keys().forEach { key ->
            var value: Any = input.get(key)
            if (key == "deletionThreshold") value = min(49, max(0, (value as Number).toInt()))
            if (key == "maxConcurrent") value = min(64, max(1, (value as Number).toInt()))
            settings.put(key, value)
        }
        persist(); return settings
    }

    private fun addSubscription(input: JSONObject): JSONObject {
        val subscription = JSONObject().apply {
            put("id", id(input.getString("url"))); put("name", input.optString("name", "Подписка").ifBlank { "Подписка" })
            put("url", input.getString("url")); put("skipAutoUpdate", false); put("count", 0)
        }
        replaceById(state.getJSONArray("subscriptions"), subscription)
        refresh(subscription)
        return subscription
    }

    private fun refreshSubscription(subscriptionId: String): JSONObject {
        val subscription = find(state.getJSONArray("subscriptions"), subscriptionId)
            ?: throw IllegalArgumentException("Подписка не найдена")
        refresh(subscription); return subscription
    }

    private fun refresh(subscription: JSONObject) {
        val connection = URL(subscription.getString("url")).openConnection() as HttpURLConnection
        connection.connectTimeout = 20_000; connection.readTimeout = 20_000
        connection.setRequestProperty("User-Agent", "SalgrVPN/0.1 Android")
        val text = connection.inputStream.bufferedReader().use { it.readText() }
        val parsed = parseSubscription(text, subscription.getString("id"))
        val configs = state.getJSONArray("configs")
        val retained = (0 until configs.length()).map { configs.getJSONObject(it) }
            .filter { it.getString("subscriptionId") != subscription.getString("id") }
        state.put("configs", JSONArray(retained + parsed))
        subscription.put("count", parsed.size).put("updatedAt", Date().time)
        persist()
        if (state.getJSONObject("settings").optBoolean("autoFastTest", true)) startTest("fast", subscription.getString("id"))
    }

    private fun patchSubscription(id: String, input: JSONObject): JSONObject {
        val subscription = find(state.getJSONArray("subscriptions"), id) ?: error("Подписка не найдена")
        input.keys().forEach { subscription.put(it, input.get(it)) }; persist(); return subscription
    }

    private fun addSingleConfig(input: JSONObject): JSONObject {
        val subscriptionId = "manual"
        if (find(state.getJSONArray("subscriptions"), subscriptionId) == null) {
            state.getJSONArray("subscriptions").put(JSONObject().put("id", subscriptionId).put("name", "Добавленные вручную").put("count", 0).put("skipAutoUpdate", true))
        }
        val config = parseLine(input.getString("line"), subscriptionId) ?: error("Неподдерживаемая ссылка")
        if (input.optString("name").isNotBlank()) config.put("name", input.getString("name"))
        replaceById(state.getJSONArray("configs"), config)
        find(state.getJSONArray("subscriptions"), subscriptionId)?.put("count", countConfigs(subscriptionId))
        persist(); return config
    }

    private fun startVpn(configId: String): JSONObject {
        if (!vpnPermissionGranted || VpnService.prepare(context) != null) error("Сначала разрешите создание VPN в системном диалоге")
        val config = find(state.getJSONArray("configs"), configId) ?: error("Конфигурация не найдена")
        installProfile(config)
        runBlocking(Dispatchers.IO) { Settings.rebuildServiceMode() }
        try {
            BoxService.start()
        } catch (e: Exception) {
            state.put("connected", false).put("connectedConfigId", JSONObject.NULL); persist()
            error("Не удалось запустить VPN-сервис: ${e.message}")
        }
        state.put("connected", true).put("connectedConfigId", configId); persist()
        return JSONObject().put("started", true)
    }

    private fun stopVpn(): JSONObject {
        BoxService.stop(); state.put("connected", false).put("connectedConfigId", JSONObject.NULL); persist()
        return JSONObject().put("stopped", true)
    }

    private fun installProfile(config: JSONObject) = runBlocking(Dispatchers.IO) {
        val content = toSingBox(config).toString(2)
        Libbox.checkConfig(content)
        val configDir = File(context.filesDir, "configs").also { it.mkdirs() }
        val file = File(configDir, "salgr-active.json").also { it.writeText(content) }
        val profileId = preferences.getLong("profileId", -1)
        val typed = TypedProfile().apply { type = TypedProfile.Type.Local; path = file.path }
        val existing = if (profileId > 0) ProfileManager.get(profileId) else null
        val profile = if (existing == null) {
            Profile(name = "SalgrVPN · ${config.getString("name")}", typed = typed).apply { userOrder = ProfileManager.nextOrder() }
                .let { ProfileManager.create(it, andSelect = true) }
        } else {
            existing.name = "SalgrVPN · ${config.getString("name")}"; existing.typed = typed
            ProfileManager.update(existing); Settings.selectedProfile = existing.id; existing
        }
        preferences.edit().putLong("profileId", profile.id).apply()
    }

    private fun startTest(type: String, subscriptionId: String): JSONObject {
        if (state.has("testProgress") && !state.isNull("testProgress")) error("Тест уже выполняется")
        val targets = configsFor(subscriptionId)
        state.put("testProgress", JSONObject().put("type", type).put("completed", 0).put("total", targets.size)); persist()
        executor.submit { if (type == "fast") runFast(targets) else runSlow(targets) }
        return state.getJSONObject("testProgress")
    }

    private fun runFast(targets: List<JSONObject>) {
        targets.forEachIndexed { index, config ->
            val before = config.optDouble("rating", 50.0)
            val ping = tcpDelay(config.optString("host"), config.optInt("port"))
            config.put("ping", if (ping >= 0) ping else JSONObject.NULL)
            val after = clamp(before + if (ping >= 0) 0 else -10)
            config.put("rating", after)
            addReport(config, if (ping >= 0) "passed" else "fast-failed", before, after, ping)
            synchronized(lock) { state.getJSONObject("testProgress").put("completed", index + 1); persist() }
        }
        finishTest(deleteBelowThreshold = false)
    }

    /** Full test: fast gate, start this outbound as the device VPN, then verify and measure real HTTPS traffic. */
    private fun runSlow(targets: List<JSONObject>) {
        targets.forEachIndexed { index, config ->
            val before = config.optDouble("rating", 50.0)
            val ping = tcpDelay(config.getString("host"), config.getInt("port"))
            if (ping < 0) {
                val after = clamp(before - 10); config.put("rating", after)
                addReport(config, "fast-failed", before, after, ping)
            } else try {
                if (!vpnPermissionGranted) error("VPN permission missing")
                installProfile(config); runBlocking(Dispatchers.IO) { Settings.rebuildServiceMode() }
                BoxService.stop(); Thread.sleep(700); BoxService.start(); Thread.sleep(3_000)
                val measurement = measureVpnTraffic()
                val baseline = 18.0
                val speedDelta = measurement.first - baseline
                val after = clamp(before + 10 + speedDelta)
                config.put("rating", after).put("ping", ping).put("traffic", formatBytes(measurement.second))
                addReport(config, "passed", before, after, ping, measurement.first, measurement.second)
            } catch (error: Throwable) {
                val after = clamp(before - 20); config.put("rating", after)
                addReport(config, "vpn-failed", before, after, ping, error = error.message)
            }
            synchronized(lock) { state.getJSONObject("testProgress").put("completed", index + 1); persist() }
        }
        BoxService.stop(); finishTest(deleteBelowThreshold = true)
    }

    private fun measureVpnTraffic(): Pair<Double, Long> {
        val requested = 5_000_000L
        val started = System.nanoTime()
        val connection = URL("https://speed.cloudflare.com/__down?bytes=$requested").openConnection() as HttpURLConnection
        connection.connectTimeout = 12_000; connection.readTimeout = 25_000; connection.useCaches = false
        var bytes = 0L
        connection.inputStream.use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) { val read = input.read(buffer); if (read < 0) break; bytes += read }
        }
        if (bytes < 100_000) error("Недостаточно тестового трафика")
        val seconds = (System.nanoTime() - started) / 1e9
        return (bytes * 8.0 / seconds / 1_000_000.0) to bytes
    }

    private fun finishTest(deleteBelowThreshold: Boolean) = synchronized(lock) {
        val threshold = state.getJSONObject("settings").optInt("deletionThreshold", 25)
        val kept = (0 until state.getJSONArray("configs").length()).map { state.getJSONArray("configs").getJSONObject(it) }
            .filter { !deleteBelowThreshold || it.optDouble("rating", 50.0) >= threshold }
        state.put("configs", JSONArray(kept)).put("testProgress", JSONObject.NULL); persist()
    }

    private fun addReport(config: JSONObject, status: String, before: Double, after: Double, ping: Int, speed: Double? = null, bytes: Long = 0, error: String? = null) = synchronized(lock) {
        val report = JSONObject().put("configName", config.getString("name")).put("createdAt", Date().time)
            .put("status", status).put("host", config.getString("host")).put("port", config.getInt("port"))
            .put("protocol", config.getString("protocol")).put("fastPingMs", if (ping >= 0) ping else JSONObject.NULL)
            .put("ratingBefore", before).put("ratingAfter", after).put("rawDelta", after - before).put("appliedDelta", after - before)
        if (speed != null) report.put("speed", JSONObject().put("averageMbps", speed).put("downloadedBytes", bytes).put("samples", 1))
        if (error != null) report.put("error", error)
        state.getJSONArray("testReports").put(0, report)
    }

    private fun tcpDelay(host: String, port: Int): Int = try {
        val started = System.nanoTime(); Socket().use { it.connect(InetSocketAddress(host, port), 5_000) }
        ((System.nanoTime() - started) / 1_000_000).toInt()
    } catch (_: Exception) { -1 }

    private fun parseSubscription(raw: String, subscriptionId: String): List<JSONObject> {
        var source = raw.trim()
        if (!source.contains("://")) runCatching { source = String(Base64.decode(source, Base64.DEFAULT)) }
        val unique = linkedMapOf<String, JSONObject>()
        source.lineSequence().forEach { line ->
            runCatching { parseLine(line.trim(), subscriptionId) }.getOrNull()?.let { config ->
                if (!isGarbageHost(config.getString("host"))) unique.putIfAbsent(config.getString("id"), config)
            }
        }
        return unique.values.toList()
    }

    private fun parseLine(line: String, subscriptionId: String): JSONObject? {
        if (line.isBlank() || line.startsWith('#')) return null
        return when {
            line.startsWith("vmess://") -> {
                val data = JSONObject(String(Base64.decode(line.removePrefix("vmess://"), Base64.DEFAULT)))
                config(subscriptionId, "vmess", data.optString("ps", data.getString("add")), data.getString("add"), data.getString("port").toInt(), data.getString("id"), data.optString("sni", data.optString("host")), data.optString("net", "tcp"), data.optString("path"), data.optString("tls"), data.optInt("aid"))
            }
            line.startsWith("ss://") -> parseShadowsocks(line, subscriptionId)
            line.startsWith("vless://") || line.startsWith("trojan://") -> {
                val uri = Uri.parse(line); val protocol = uri.scheme!!; val query = uri
                config(subscriptionId, protocol, Uri.decode(uri.fragment ?: uri.host), uri.host!!, uri.port.takeIf { it > 0 } ?: 443, uri.userInfo ?: "", query.getQueryParameter("sni") ?: query.getQueryParameter("peer") ?: "", query.getQueryParameter("type") ?: "tcp", query.getQueryParameter("path") ?: "", query.getQueryParameter("security") ?: "", 0, query.getQueryParameter("flow") ?: "")
            }
            else -> null
        }
    }

    private fun parseShadowsocks(line: String, subscriptionId: String): JSONObject {
        val noScheme = line.removePrefix("ss://"); val hashIndex = noScheme.indexOf('#')
        val name = if (hashIndex >= 0) Uri.decode(noScheme.substring(hashIndex + 1)) else "Shadowsocks"
        var main = noScheme.substring(0, if (hashIndex >= 0) hashIndex else noScheme.length).substringBefore('?')
        if (!main.contains('@')) main = String(Base64.decode(main, Base64.URL_SAFE or Base64.NO_WRAP))
        val credential = main.substringBeforeLast('@'); val endpoint = Uri.parse("tcp://${main.substringAfterLast('@')}")
        return config(subscriptionId, "shadowsocks", name, endpoint.host!!, endpoint.port, credential.substringAfter(':'), "", "tcp", "", "", 0).put("method", credential.substringBefore(':'))
    }

    private fun config(sub: String, protocol: String, name: String, host: String, port: Int, credential: String, sni: String, transport: String, path: String, security: String, alterId: Int, flow: String = "") = JSONObject().apply {
        val key = "$protocol|$host|$port|$credential|$sni"
        put("id", id(key)); put("subscriptionId", sub); put("protocol", protocol); put("name", name.ifBlank { host })
        put("host", host); put("port", port); put("credential", credential); put("sni", sni)
        put("transport", transport); put("path", path); put("security", security); put("alterId", alterId); put("flow", flow); put("rating", 50)
    }

    private fun toSingBox(c: JSONObject) = JSONObject().apply {
        put("log", JSONObject().put("level", "info"))
        put("inbounds", JSONArray().put(JSONObject().put("type", "tun").put("tag", "tun-in").put("address", JSONArray().put("172.19.0.1/30")).put("auto_route", true).put("strict_route", true)))
        val outbound = JSONObject().put("type", c.getString("protocol")).put("tag", "proxy").put("server", c.getString("host")).put("server_port", c.getInt("port"))
        when (c.getString("protocol")) {
            "vless", "vmess" -> outbound.put("uuid", c.getString("credential"))
            "shadowsocks" -> outbound.put("method", c.getString("method")).put("password", c.getString("credential"))
            else -> outbound.put("password", c.getString("credential"))
        }
        if (c.optInt("alterId") > 0) outbound.put("alter_id", c.getInt("alterId"))
        if (c.optString("flow").isNotBlank()) outbound.put("flow", c.getString("flow"))
        if (c.optString("security") == "tls" || c.optString("sni").isNotBlank()) outbound.put("tls", JSONObject().put("enabled", true).put("server_name", c.optString("sni", c.getString("host"))))
        val transport = c.optString("transport", "tcp")
        if (transport != "tcp") outbound.put("transport", JSONObject().put("type", transport).apply { if (c.optString("path").isNotBlank()) put("path", c.getString("path")) })
        put("outbounds", JSONArray().put(outbound).put(JSONObject().put("type", "direct").put("tag", "direct")))
        put("route", JSONObject().put("final", "proxy").put("auto_detect_interface", true))
    }

    private fun isGarbageHost(host: String): Boolean = try {
        if (host.equals("localhost", true)) true else InetAddress.getAllByName(host).any { address ->
            val bytes = address.address.map { it.toInt() and 255 }
            address.isLoopbackAddress || address.isLinkLocalAddress || address.isSiteLocalAddress ||
                (bytes.size == 4 && (bytes[0] == 10 || bytes[0] == 127 || bytes[0] == 169 && bytes[1] == 254 || bytes[0] == 172 && bytes[1] in 16..31 || bytes[0] == 192 && bytes[1] == 168))
        }
    } catch (_: Exception) { false }

    private fun id(value: String): String = MessageDigest.getInstance("SHA-256").digest(value.toByteArray()).take(8).joinToString("") { "%02x".format(it) }
    private fun find(array: JSONArray, id: String): JSONObject? = (0 until array.length()).map { array.getJSONObject(it) }.find { it.optString("id") == id }
    private fun replaceById(array: JSONArray, value: JSONObject) { for (i in 0 until array.length()) if (array.getJSONObject(i).optString("id") == value.getString("id")) { array.put(i, value); return }; array.put(value) }
    private fun configsFor(sub: String) = (0 until state.getJSONArray("configs").length()).map { state.getJSONArray("configs").getJSONObject(it) }.filter { it.getString("subscriptionId") == sub }
    private fun countConfigs(sub: String) = configsFor(sub).size
    private fun clamp(value: Double) = min(100.0, max(0.0, value))
    private fun formatBytes(bytes: Long) = if (bytes >= 1_000_000) "${bytes / 1_000_000} МБ" else "${bytes / 1_000} КБ"
    override fun close() { executor.shutdownNow() }
}