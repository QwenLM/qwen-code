package com.qwen.mobileshell

import java.io.OutputStream
import java.nio.ByteBuffer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

internal class DownloadStream(val id: Int, private val size: Int) {
    init { require(size in 0..100 * 1024 * 1024) }

    private val frames = ArrayBlockingQueue<ByteArray>(1)
    @Volatile private var requested = false
    @Volatile var cancelled = false
        private set

    fun cancel() {
        cancelled = true
        frames.offer(ByteArray(0))
    }

    fun receive(frame: ByteArray) {
        if (frame.size >= 8 && ByteBuffer.wrap(frame).int == id) {
            if (!requested || frame.size > 8 + CHUNK) return cancel()
            requested = false
            if (!frames.offer(frame)) cancel()
        }
    }

    fun write(output: OutputStream, request: (Int) -> Unit) {
        var offset = 0
        while (offset < size) {
            check(!cancelled)
            requested = true
            request(offset)
            val frame = checkNotNull(frames.poll(30, TimeUnit.SECONDS))
            val count = minOf(CHUNK, size - offset)
            check(!cancelled && frame.size == 8 + count && ByteBuffer.wrap(frame).getInt(4) == offset)
            output.write(frame, 8, count)
            offset += count
        }
        check(!cancelled)
    }

    companion object {
        const val CHUNK = 256 * 1024

        fun filename(raw: String): String {
            val name = raw.replace(Regex("[/\\\\\\p{Cc}\\p{Cf}\\p{Cs}]"), "_")
                .trim().trimEnd('.').ifBlank { "download" }
            if (name.toByteArray().size <= 255) return name
            val extension = name.takeLast(16).substringAfterLast('.', "")
            val suffix = if (extension.isEmpty()) "" else ".$extension"
            val limit = 255 - suffix.toByteArray().size
            val stem = name.toByteArray().decodeToString(0, limit).trimEnd('\uFFFD')
            return stem + suffix
        }
    }
}
