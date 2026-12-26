package com.saral.downloadmanager

import java.net.URLDecoder
import java.util.Locale

/** Pure parsing and formatting helpers (JVM-tested in app/src/test). */
object Format {
    private val UNITS = arrayOf("B", "KB", "MB", "GB", "TB")
    private val URL_RE = Regex("https?://\\S+")
    private val SCHEME_RE = Regex("^[a-zA-Z][a-zA-Z0-9+.\\-]*:")
    private val BAD_NAME_CHARS = Regex("[\\u0000-\\u001F\\u007F\"*?<>|:]")
    private val DISPOSITION_STAR = Regex("filename\\*\\s*=\\s*([^;]+)", RegexOption.IGNORE_CASE)
    private val DISPOSITION_PLAIN = Regex("filename\\s*=\\s*\"([^\"]+)\"|filename\\s*=\\s*([^;]+)", RegexOption.IGNORE_CASE)

    fun bytes(n: Long): String {
        if (n < 0) return "—"
        var v = n.toDouble()
        var i = 0
        while (v >= 1024 && i < UNITS.size - 1) {
            v /= 1024
            i++
        }
        return if (i == 0) "$n B" else String.format(Locale.US, "%.1f %s", v, UNITS[i])
    }

    fun speed(bytesPerSecond: Long): String = if (bytesPerSecond <= 0) "" else bytes(bytesPerSecond) + "/s"

    fun eta(remainingBytes: Long, bytesPerSecond: Long): String {
        if (bytesPerSecond <= 0 || remainingBytes < 0) return ""
        val s = remainingBytes / bytesPerSecond
        return when {
            s < 60 -> String.format(Locale.US, "0:%02d", s)
            s < 3600 -> String.format(Locale.US, "%d:%02d", s / 60, s % 60)
            else -> String.format(Locale.US, "%d h %02d min", s / 3600, (s % 3600) / 60)
        }
    }

    fun percent(done: Long, total: Long): Int =
        if (total <= 0) 0 else ((done.coerceIn(0, total) * 100) / total).toInt()

    /** Trims, assumes https when no scheme is given, and accepts only http(s) links. */
    fun normalizeUrl(raw: String): String? {
        var s = raw.trim()
        if (s.isEmpty()) return null
        if (!s.contains("://")) {
            // A bare host (or host:port) gets https; other schemes (magnet:, mailto:, file:) are not download links.
            val scheme = SCHEME_RE.find(s)
            if (scheme != null && s.getOrNull(scheme.value.length)?.isDigit() != true) return null
            s = "https://$s"
        }
        val lower = s.lowercase(Locale.US)
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) return null
        val rest = s.substringAfter("://")
        val host = rest.substringBefore('/').substringBefore('?').substringBefore('#')
        if (host.isEmpty() || host.any { it.isWhitespace() }) return null
        return s
    }

    fun extractUrl(text: String?): String? {
        val found = text?.let { URL_RE.find(it)?.value } ?: return null
        return found.trimEnd('.', ',', ')', ']', '"', '\'', ';')
    }

    fun sanitizeFileName(name: String): String {
        val cleaned = name.substringAfterLast('/').substringAfterLast('\\')
            .replace(BAD_NAME_CHARS, "_")
            .trim()
            .trimEnd('.')
            .trim(' ')
        val base = if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "download" else cleaned
        if (base.length <= 120) return base
        val dot = base.lastIndexOf('.')
        return if (dot > 0 && base.length - dot <= 16) base.take(120 - (base.length - dot)) + base.substring(dot) else base.take(120)
    }

    fun fileNameFrom(url: String, disposition: String? = null): String {
        val fromHeader = disposition?.let { parseDispositionName(it) }
        if (!fromHeader.isNullOrBlank()) return sanitizeFileName(fromHeader)
        val path = url.substringAfter("://").substringAfter('/', "").substringBefore('#').substringBefore('?')
        val last = path.substringAfterLast('/')
        val decoded = try {
            URLDecoder.decode(last, "UTF-8")
        } catch (_: Exception) {
            last
        }
        return sanitizeFileName(decoded)
    }

    internal fun parseDispositionName(header: String): String? {
        val star = DISPOSITION_STAR.find(header)?.groupValues?.get(1)?.trim()?.trim('"')
        if (!star.isNullOrEmpty()) {
            val value = star.substringAfter("''", star)
            return try {
                URLDecoder.decode(value, "UTF-8")
            } catch (_: Exception) {
                value
            }
        }
        val plain = DISPOSITION_PLAIN.find(header) ?: return null
        return plain.groupValues[1].ifEmpty { plain.groupValues[2] }.trim()
    }
}
