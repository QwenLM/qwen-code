package com.qwen.mobileshell

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DownloadsDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val request = """{"id":1,"size":4,"name":"数据.bin","mime":"application/octet-stream"}"""

    @Test fun cancelledOrStalePickerCannotWriteToALaterDestination() {
        val replies = mutableListOf<String>()
        val launches = mutableListOf<Intent>()
        val downloads = NativeDownloads(context) { launches.add(it) }
        fun begin() = downloads.begin(request, { true }) { replies.add(it) }
        begin()
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, launches.single().action)
        assertEquals("数据.bin", launches.single().getStringExtra(Intent.EXTRA_TITLE))
        downloads.cancel()
        begin()
        assertEquals(1, launches.size)
        downloads.result(Activity.RESULT_OK, Intent().setData(FilePickerFixtureProvider.SAVE_URI))
        begin()
        downloads.result(Activity.RESULT_CANCELED, null)
        assertEquals(listOf("1:choosing", "1:cancelled", "1:busy", "1:choosing", "1:cancelled"), replies)
        assertEquals(2, launches.size)
    }

    @Test fun rejectsMissingWriteFlagsAndFilePaths() {
        val replies = mutableListOf<String>()
        val downloads = NativeDownloads(context) {}
        for (data in listOf(Intent().setData(FilePickerFixtureProvider.SAVE_URI),
            Intent().setData(Uri.parse("file:///private")).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION))) {
            downloads.begin(request, { true }) { replies.add(it) }
            downloads.result(Activity.RESULT_OK, data)
        }
        assertEquals(listOf("1:choosing", "1:error", "1:choosing", "1:error"), replies)
    }

    @Test fun webViewWritesBinaryOnlyFromTopFrameToGrantedDocument() {
        assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER))
        val resolver = context.contentResolver
        val base = FilePickerFixtureProvider.BASE_URI
        val uri = FilePickerFixtureProvider.SAVE_URI
        resolver.call(base, "save", null, null)
        val saved = CountDownLatch(1)
        val launches = mutableListOf<String>()
        lateinit var view: WebView
        lateinit var downloads: NativeDownloads
        val main = Handler(Looper.getMainLooper())
        try {
            instrumentation.runOnMainSync {
                view = WebView(context)
                view.settings.javaScriptEnabled = true
                downloads = NativeDownloads(context) { intent ->
                    val name = intent.getStringExtra(Intent.EXTRA_TITLE).orEmpty()
                    launches.add(name)
                    if (name == "complete") saved.countDown()
                    else main.post {
                        downloads.result(Activity.RESULT_OK, Intent().setData(uri).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
                    }
                }
                val origin = "https://example.test/"
                downloads.attach(view, origin) { true }
                view.loadDataWithBaseURL(origin, """
                    <iframe srcdoc="<script>QwenAndroidSave.postMessage(JSON.stringify({id:3,size:0,name:'iframe'}))</script>"></iframe>
                    <script>
                    const bridge = QwenAndroidSave;
                    bridge.onmessage = ({data}) => {
                      if (data === '1:0') bridge.postMessage(new Uint8Array([0,0,0,1,0,0,0,0,0,255,1,128]).buffer);
                      if (data === '1:saved') bridge.postMessage(JSON.stringify({id:2,size:0,name:'complete'}));
                    };
                    onload = () => bridge.postMessage('$request');
                    </script>
                """.trimIndent(), "text/html", "UTF-8", origin)
            }
            assertTrue("WebView did not receive saved", saved.await(15, TimeUnit.SECONDS))
            assertEquals(listOf("数据.bin", "complete"), launches)
            val bytes = resolver.openInputStream(uri)!!.use { it.readBytes() }
            assertArrayEquals(byteArrayOf(0, -1, 1, -128), bytes)
        } finally {
            instrumentation.runOnMainSync {
                downloads.cancel()
                view.destroy()
            }
            resolver.call(base, "reset", null, null)
        }
    }
}
