package com.saral.downloadmanager

import java.net.URLDecoder
import java.util.Locale

/** Pure parsing and formatting helpers (JVM-tested in app/src/test). */
object Format {
    private val UNITS = arrayOf("B", "KB", "MB", "GB", "TB")
    private val LINK_RE = Regex("magnet:\\?[^\\s\"'<>]+|https?://\\S+", RegexOption.IGNORE_CASE)
    private val BTIH_HEX = Regex("^urn:btih:([0-9a-fA-F]{40})$", RegexOption.IGNORE_CASE)
    private val BTIH_B32 = Regex("^urn:btih:([a-zA-Z2-7]{32})$", RegexOption.IGNORE_CASE)
    private val BTMH_V2 = Regex("^urn:btmh:1220([0-9a-fA-F]{64})$", RegexOption.IGNORE_CASE)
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

    /** Trimmed magnet URI when it carries a usable v1 (btih, hex or base32) or v2 (btmh) info hash. */
    fun normalizeMagnet(raw: String): String? {
        val s = raw.trim()
        if (!s.startsWith("magnet:?", ignoreCase = true)) return null
        return if (magnetParams(s, "xt").any { hashFromXt(it) != null }) s else null
    }

    /**
     * Dedupe identity matching libtorrent's `info_hash_t::get_best()`: the v2 hash truncated to
     * 20 bytes (40 hex) when the magnet carries one, else the v1 hash.
     */
    fun magnetInfoHash(magnet: String): String? {
        val hashes = magnetParams(magnet, "xt").mapNotNull { hashFromXt(it) }
        return hashes.firstOrNull { it.length == 64 }?.take(40) ?: hashes.firstOrNull()
    }

    fun magnetName(magnet: String): String? = magnetParams(magnet, "dn")
        .firstOrNull { it.isNotBlank() }
        ?.let { sanitizeFileName(it.trim()) }

    /** A download link: a magnet URI or an http(s) URL (with https assumed for bare hosts). */
    fun normalizeLink(raw: String): String? = normalizeMagnet(raw) ?: normalizeUrl(raw)

    fun extractUrl(text: String?): String? {
        val found = text?.let { LINK_RE.find(it)?.value } ?: return null
        return found.trimEnd('.', ',', ')', ']', '"', '\'', ';')
    }

    private fun magnetParams(magnet: String, key: String): List<String> {
        val s = magnet.trim()
        if (!s.startsWith("magnet:?", ignoreCase = true)) return emptyList()
        return s.substringAfter('?').split('&').mapNotNull { pair ->
            val eq = pair.indexOf('=')
            if (eq <= 0 || !decode(pair.substring(0, eq)).equals(key, ignoreCase = true)) return@mapNotNull null
            decode(pair.substring(eq + 1))
        }
    }

    private fun decode(s: String): String = try {
        URLDecoder.decode(s, "UTF-8")
    } catch (_: Exception) {
        s
    }

    private fun hashFromXt(xt: String): String? = when {
        BTIH_HEX.matches(xt) -> BTIH_HEX.find(xt)!!.groupValues[1].lowercase(Locale.US)
        BTIH_B32.matches(xt) -> base32Hex(BTIH_B32.find(xt)!!.groupValues[1])
        BTMH_V2.matches(xt) -> BTMH_V2.find(xt)!!.groupValues[1].lowercase(Locale.US)
        else -> null
    }

    /** RFC 4648 base32 (no padding) → lowercase hex; 32 chars decode to the 20-byte v1 hash. */
    private fun base32Hex(s: String): String {
        var buffer = 0L
        var bits = 0
        val out = StringBuilder(40)
        for (c in s.uppercase(Locale.US)) {
            val v = when (c) {
                in 'A'..'Z' -> c - 'A'
                in '2'..'7' -> c - '2' + 26
                else -> return ""
            }
            buffer = (buffer shl 5) or v.toLong()
            bits += 5
            if (bits >= 8) {
                bits -= 8
                out.append(String.format(Locale.US, "%02x", (buffer shr bits) and 0xFF))
                buffer = buffer and ((1L shl bits) - 1)
            }
        }
        return out.toString()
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
