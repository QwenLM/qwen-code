package com.qwen.mobileshell

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

internal class NativeDownloads(context: Context, private val launch: (Intent) -> Unit) {
    private val app = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val timeout = Runnable { finish("error") }
    private var pending: DownloadStream? = null
    private var respond: ((String) -> Unit)? = null
    private var isCurrent: (() -> Boolean)? = null
    var awaitingResult = false

    fun attach(view: WebView, origin: String, current: () -> Boolean) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) return
        WebViewCompat.addWebMessageListener(view, "QwenAndroidSave", setOf(origin.trimEnd('/'))) {
            sender, message, source, top, proxy ->
            val active = { current() && OriginPolicy.isSameOrigin(origin, view.url.orEmpty()) }
            if (!top || sender !== view || !OriginPolicy.isSameOrigin(origin, source.toString()) ||
                !active()) return@addWebMessageListener
            if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) {
                if (!awaitingResult && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)) {
                    pending?.receive(message.arrayBuffer)
                }
            } else {
                begin(message.data.orEmpty(), active) { response ->
                    if (active()) proxy.postMessage(response)
                }
            }
        }
    }

    fun begin(metadata: String, current: () -> Boolean, reply: (String) -> Unit) {
        if (metadata.length > 4096) return
        val json = try { JSONObject(metadata) } catch (_: Exception) { return }
        val id = json.opt("id") as? Int ?: return
        if (json.optBoolean("abort")) {
            if (pending?.id == id) finish("cancelled")
            return
        }
        if (pending != null || awaitingResult || writing.get()) return reply("$id:busy")
        try {
            val size = json.opt("size") as? Int ?: return reply("$id:error")
            val stream = DownloadStream(id, size)
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = json.optString("mime").takeIf { it.matches(MIME) } ?: "application/octet-stream"
                putExtra(Intent.EXTRA_TITLE, DownloadStream.filename(json.getString("name")))
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }
            pending = stream
            respond = reply
            isCurrent = current
            awaitingResult = true
            launch(intent)
        } catch (_: Exception) {
            awaitingResult = false
            pending = null
            respond = null
            isCurrent = null
            return reply("$id:error")
        }
        reply("$id:choosing")
    }

    fun result(code: Int, data: Intent?) {
        if (!awaitingResult) return
        awaitingResult = false
        val stream = pending ?: return
        if (code == Activity.RESULT_CANCELED || isCurrent?.invoke() != true) return finish("cancelled")
        val uri = try {
            if (code != Activity.RESULT_OK || data == null || data.clipData != null ||
                data.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION == 0) null else data.data
        } catch (_: RuntimeException) { null }
        if (uri == null || uri.scheme != "content" || uri.authority.isNullOrBlank()) return finish("error")
        if (!writing.compareAndSet(false, true)) return finish("busy")
        main.postDelayed(timeout, 30_000)
        // Provider calls can outlive the Activity even after the watchdog fires.
        val owner = WeakReference(this)
        write(app, uri, stream, main) { status -> owner.get()?.progress(stream, status) }
    }

    private fun progress(stream: DownloadStream, status: String) {
        if (pending !== stream) return
        if (status == "saved" || status == "error") finish(status)
        else {
            main.removeCallbacks(timeout)
            main.postDelayed(timeout, 30_000)
            respond?.invoke("${stream.id}:$status")
        }
    }

    fun cancel() {
        // A picker already launched still owns the next Activity result.
        finish("cancelled")
    }

    private fun finish(status: String) {
        val stream = pending ?: return
        main.removeCallbacks(timeout)
        stream.cancel()
        pending = null
        val reply = respond
        respond = null
        isCurrent = null
        reply?.invoke("${stream.id}:$status")
    }

    companion object {
        private val MIME = Regex("[a-zA-Z0-9!#$&^_.+-]{1,127}/[a-zA-Z0-9!#$&^_.+-]{1,127}")
        private val writing = AtomicBoolean()

        private fun write(app: Context, uri: Uri, stream: DownloadStream, main: Handler, report: (String) -> Unit) {
            thread(name = "document-save") {
                val status = try {
                    val provider = checkNotNull(app.packageManager.resolveContentProvider(uri.authority!!, 0))
                    check(provider.applicationInfo.uid != Process.myUid())
                    check(app.checkUriPermission(uri, Process.myPid(), Process.myUid(),
                        Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED)
                    check(!stream.cancelled)
                    checkNotNull(app.contentResolver.openOutputStream(uri, "wt")).use { output ->
                        stream.write(output) { offset -> main.post { report(offset.toString()) } }
                    }
                    "saved"
                } catch (_: Exception) { "error" }
                writing.set(false)
                main.post { report(status) }
            }
        }
    }
}
