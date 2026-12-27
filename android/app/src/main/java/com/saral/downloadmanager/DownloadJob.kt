package com.saral.downloadmanager

import org.json.JSONArray
import org.json.JSONObject

enum class Status { QUEUED, DOWNLOADING, PAUSED, DONE, FAILED }

enum class JobKind { HTTP, TORRENT }

data class Segment(val start: Long, val end: Long, val done: Long = 0L) {
    val length: Long get() = end - start + 1
}

data class DownloadJob(
    val id: String,
    val url: String,
    val name: String,
    val status: Status = Status.QUEUED,
    val total: Long = -1L,
    val segments: List<Segment> = emptyList(),
    val done: Long = 0L,
    val speed: Long = 0L,
    val error: String? = null,
    val uri: String? = null,
    val etag: String? = null,
    val mime: String? = null,
    val createdAt: Long = System.currentTimeMillis(),
    val kind: JobKind = JobKind.HTTP,
    val infoHash: String? = null,
    val peers: Int = 0, // live only, not persisted
) {
    val percent: Int get() = Format.percent(done, total)
    val isActive: Boolean get() = status == Status.QUEUED || status == Status.DOWNLOADING

    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("url", url)
        put("name", name)
        put("status", status.name)
        put("total", total)
        put("done", done)
        put("error", error ?: JSONObject.NULL)
        put("uri", uri ?: JSONObject.NULL)
        put("etag", etag ?: JSONObject.NULL)
        put("mime", mime ?: JSONObject.NULL)
        put("createdAt", createdAt)
        put("kind", kind.name)
        put("infoHash", infoHash ?: JSONObject.NULL)
        put("segments", JSONArray().apply {
            segments.forEach { s -> put(JSONArray().put(s.start).put(s.end).put(s.done)) }
        })
    }

    companion object {
        private fun JSONObject.optText(key: String): String? = if (isNull(key)) null else optString(key).ifEmpty { null }

        fun fromJson(o: JSONObject): DownloadJob {
            val segs = mutableListOf<Segment>()
            o.optJSONArray("segments")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val s = arr.optJSONArray(i) ?: continue
                    segs += Segment(s.optLong(0), s.optLong(1), s.optLong(2))
                }
            }
            var status = runCatching { Status.valueOf(o.optString("status", "PAUSED")) }.getOrDefault(Status.PAUSED)
            // The process died mid-download: keep the bytes, wait for the user to resume.
            if (status == Status.QUEUED || status == Status.DOWNLOADING) status = Status.PAUSED
            return DownloadJob(
                id = o.getString("id"),
                url = o.getString("url"),
                name = o.optString("name", "download").ifEmpty { "download" },
                status = status,
                total = o.optLong("total", -1L),
                segments = segs,
                done = o.optLong("done", 0L),
                error = o.optText("error"),
                uri = o.optText("uri"),
                etag = o.optText("etag"),
                mime = o.optText("mime"),
                createdAt = o.optLong("createdAt", System.currentTimeMillis()),
                kind = runCatching { JobKind.valueOf(o.optString("kind", "HTTP")) }.getOrDefault(JobKind.HTTP),
                infoHash = o.optText("infoHash"),
            )
        }
    }
}
