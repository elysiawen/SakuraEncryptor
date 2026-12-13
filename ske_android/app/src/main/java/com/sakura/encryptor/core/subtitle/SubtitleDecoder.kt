package com.sakura.encryptor.core.subtitle

import com.sakura.encryptor.core.player.LyricLine

/**
 * Turns raw subtitle bytes into text.
 *
 * Port of the web client's `decodeSubtitleBuffer`: respect a BOM, prefer UTF-8,
 * then fall back to the CJK encodings that are common in subtitles.
 */
object SubtitleDecoder {

    fun decode(bytes: ByteArray): String {
        if (bytes.isEmpty()) return ""

        // UTF-8 BOM
        if (bytes.size >= 3 &&
            bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() && bytes[2] == 0xBF.toByte()
        ) {
            return String(bytes, 3, bytes.size - 3, Charsets.UTF_8)
        }

        // UTF-16 LE / BE BOM
        if (bytes.size >= 2 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xFE.toByte()) {
            return decodeWith(bytes, 2, "UTF-16LE") ?: String(bytes, Charsets.UTF_8)
        }
        if (bytes.size >= 2 && bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte()) {
            return decodeWith(bytes, 2, "UTF-16BE") ?: String(bytes, Charsets.UTF_8)
        }

        // Strict UTF-8 first.
        strictUtf8(bytes)?.let { return it }

        // Then the usual CJK encodings seen in the wild.
        for (charset in listOf("GBK", "GB18030", "Big5")) {
            val text = decodeWith(bytes, 0, charset)
            if (text != null && text.isNotBlank()) return text
        }

        return String(bytes, Charsets.UTF_8)
    }

    /** Decode with [charset], returning null when the bytes do not validate. */
    private fun decodeWith(bytes: ByteArray, offset: Int, charset: String): String? = runCatching {
        val decoder = java.nio.charset.Charset.forName(charset).newDecoder()
            .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
            .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
        decoder.decode(java.nio.ByteBuffer.wrap(bytes, offset, bytes.size - offset)).toString()
    }.getOrNull()

    private fun strictUtf8(bytes: ByteArray): String? = decodeWith(bytes, 0, "UTF-8")

    /**
     * Media3 parses SubRip natively, so SRT is passed through untouched.
     * VTT is normalised to start with the required `WEBVTT` header.
     */
    fun ensureVtt(text: String): String {
        val clean = text.removePrefix("\uFEFF")
        val head = clean.trimStart()
        return if (head.startsWith("WEBVTT", ignoreCase = true)) clean else "WEBVTT\n\n$clean"
    }
}

/**
 * Turns subtitle text into timed lines for the now-playing panel.
 *
 * A video listened to as audio has no lyrics, but it may ship subtitles; they
 * are shown where lyrics would be. Only the start time and the text of each cue
 * are kept — that is all the panel needs to highlight the current line and jump
 * to another one.
 *
 * SRT and VTT share the `start --> end` line; ASS/SSA put every field of a cue
 * on one `Dialogue:` row.
 */
object SubtitleCues {

    private val TIMESTAMP = Regex("""(\d{1,3}):(\d{1,2}):(\d{1,2})[.,](\d{1,3})""")
    private val MARKUP = Regex("""<[^>]+>|\{[^}]*\}""")
    private val SPACES = Regex("""[ \t]+""")

    fun parse(text: String, extension: String): List<LyricLine> {
        val lines = when (extension.lowercase()) {
            "ass", "ssa" -> parseAss(text)
            else -> parseArrowed(text)
        }
        return lines
            .filter { it.text.isNotBlank() }
            .distinctBy { it.timeMs to it.text }
            .sortedBy { it.timeMs }
    }

    /** SRT and WebVTT: a timing line, then the text until a blank line. */
    private fun parseArrowed(text: String): List<LyricLine> {
        val source = text.removePrefix("\uFEFF").lines()
        val cues = ArrayList<LyricLine>()
        var index = 0
        while (index < source.size) {
            val line = source[index]
            index++
            if (!line.contains("-->")) continue

            val start = timestampOf(line.substringBefore("-->")) ?: continue
            val body = ArrayList<String>()
            while (index < source.size && source[index].isNotBlank()) {
                body += clean(source[index])
                index++
            }
            val joined = body.filter { it.isNotEmpty() }.joinToString(" ")
            if (joined.isNotEmpty()) cues += LyricLine(start, joined)
        }
        return cues
    }

    /** ASS/SSA: `Dialogue: Layer,Start,End,Style,Name,...,Text`. */
    private fun parseAss(text: String): List<LyricLine> =
        text.lineSequence()
            .map { it.trim() }
            .filter { it.startsWith("Dialogue:", ignoreCase = true) }
            .mapNotNull { line ->
                val fields = line.substringAfter(':').split(',', limit = 10)
                if (fields.size < 10) return@mapNotNull null
                val start = timestampOf(fields[1]) ?: return@mapNotNull null
                // `\N` is ASS for a line break; the panel keeps one line per cue.
                val body = clean(fields[9].replace("\\N", " "))
                if (body.isEmpty()) null else LyricLine(start, body)
            }
            .toList()

    /** `h:mm:ss.cc` / `hh:mm:ss,mmm` to milliseconds. */
    private fun timestampOf(raw: String): Long? {
        val match = TIMESTAMP.find(raw) ?: return null
        val (hours, minutes, seconds, fraction) = match.destructured
        val millis = when (fraction.length) {
            0 -> 0L
            1 -> fraction.toLong() * 100
            2 -> fraction.toLong() * 10
            else -> fraction.toLong()
        }
        return hours.toLong() * 3_600_000 +
            minutes.toLong() * 60_000 +
            seconds.toLong() * 1_000 +
            millis
    }

    /** Drop styling markup and collapse the whitespace it leaves behind. */
    private fun clean(raw: String): String =
        raw.replace(MARKUP, "")
            .replace("&nbsp;", " ")
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace(SPACES, " ")
            .trim()
}
