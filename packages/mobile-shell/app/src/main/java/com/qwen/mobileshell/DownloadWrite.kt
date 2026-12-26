package com.qwen.mobileshell

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

/** Owns no Activity, WebView or reply callback. The application resolver may block indefinitely. */
internal class DownloadWrite(
    private val application: Context,
    private val uri: Uri,
    private val buffer: DownloadBuffer,
    private val cancelled: AtomicBoolean,
) {
    @Volatile var lastProgress = SystemClock.uptimeMillis()
        private set

    fun save() {
        try {
            val path = File.createTempFile("export-", null, application.cacheDir)
            val handle = try {
                RandomAccessFile(path, "rw")
            } catch (failure: Exception) {
                path.delete()
                throw failure
            }
            handle.use { file ->
                // Unlink while empty. Even process death cannot leave a named export behind.
                check(path.delete())
                save(file)
            }
        } finally {
            buffer.clear()
        }
    }

    // The provider must get the rest of an opened file even if the page closes.
    // Stage encrypted chunks before opening it so a blocked write holds only one chunk.
    private fun save(file: RandomAccessFile) {
        val key = KeyGenerator.getInstance("AES").apply { init(128) }.generateKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val chunks = mutableListOf<Pair<ByteArray, Int>>()
        for (start in 0 until buffer.offset step DownloadBuffer.CHUNK_SIZE) {
            check(!cancelled.get())
            val count = minOf(DownloadBuffer.CHUNK_SIZE, buffer.offset - start)
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val chunk = cipher.doFinal(buffer.bytes, start, count)
            chunks.add(cipher.iv to chunk.size)
            file.write(chunk)
            lastProgress = SystemClock.uptimeMillis()
        }
        buffer.clear()
        file.seek(0)
        check(!cancelled.get())
        application.contentResolver.openOutputStream(uri, "wt").use { output ->
            checkNotNull(output)
            for ((iv, size) in chunks) {
                val chunk = ByteArray(size)
                file.readFully(chunk)
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
                output.write(cipher.doFinal(chunk))
                lastProgress = SystemClock.uptimeMillis()
            }
        }
    }
}
