package com.qwen.mobileshell

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import org.junit.Assert.*
import org.junit.Test

class DownloadStreamTest {
    private fun frame(offset: Int, bytes: ByteArray, id: Int = -7) =
        ByteBuffer.allocate(8 + bytes.size).putInt(id).putInt(offset).put(bytes).array()

    @Test fun requestsOnlyOneChunkAfterWritingThePreviousOne() {
        val input = ByteArray(DownloadStream.CHUNK * 2 + 1) { it.toByte() }
        val stream = DownloadStream(-7, input.size)
        val output = ByteArrayOutputStream()
        stream.write(output) { offset ->
            assertEquals(output.size(), offset)
            stream.receive(frame(offset, byteArrayOf(0), id = 42))
            stream.receive(frame(offset, input.copyOfRange(offset, minOf(input.size, offset + DownloadStream.CHUNK))))
        }
        assertArrayEquals(input, output.toByteArray())
    }

    @Test fun rejectsWrongOffsetOrLengthBeforeWriting() {
        for (frame in listOf(frame(1, ByteArray(2)), frame(0, ByteArray(1)), frame(0, ByteArray(3)))) {
            val stream = DownloadStream(-7, 2)
            val output = ByteArrayOutputStream()
            assertThrows(IllegalStateException::class.java) {
                stream.write(output) { stream.receive(frame) }
            }
            assertEquals(0, output.size())
        }
    }

    @Test fun cancelUnblocksTheWriterAndRejectsQueuedData() {
        val stream = DownloadStream(-7, 1)
        val output = ByteArrayOutputStream()
        assertThrows(IllegalStateException::class.java) {
            stream.write(output) {
                stream.receive(frame(0, byteArrayOf(7)))
                stream.cancel()
            }
        }
        assertEquals(0, output.size())
    }

    @Test fun boundedLengthsAndEmptyFiles() {
        DownloadStream(1, 0).write(ByteArrayOutputStream()) { fail("Empty files need no chunks") }
        DownloadStream(1, 100 * 1024 * 1024)
        assertThrows(IllegalArgumentException::class.java) { DownloadStream(1, -1) }
        assertThrows(IllegalArgumentException::class.java) { DownloadStream(1, 100 * 1024 * 1024 + 1) }
    }

    @Test fun retainsDotfilesAndUnicodeExtensionsWhileRemovingPathsAndControls() {
        assertEquals(".env", DownloadStream.filename(".env"))
        assertEquals("download", DownloadStream.filename(".."))
        assertEquals("a_b_c_d", DownloadStream.filename("a/b\\c\u202Ed"))
        val name = DownloadStream.filename("📄".repeat(100) + ".文档")
        assertTrue(name.endsWith(".文档"))
        assertTrue(name.toByteArray().size <= 255)
        assertFalse(name.contains('\uFFFD'))
    }
}
