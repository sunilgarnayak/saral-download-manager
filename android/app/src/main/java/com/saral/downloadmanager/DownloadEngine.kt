package com.saral.downloadmanager

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteConstraintException
import android.net.Uri
import android.os.Environment
import android.os.SystemClock
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicLongArray
import javax.net.ssl.SSLException
import kotlin.coroutines.coroutineContext
import kotlin.math.min
import org.libtorrent4j.TorrentStatus

class HttpException(val code: Int) : IOException("HTTP $code")

/**
 * Application-scoped download queue. Owns the job list (persisted by JobStore) and runs each
 * download as a coroutine: parallel range segments when the server allows it, one stream otherwise.
 */
class DownloadEngine(context: Context) {
    private val app = context.applicationContext
    private val store = JobStore(app)
    private val resolver = app.contentResolver
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private val handles = HashMap<String, Job>()
    private val partialsDir = File(app.filesDir, "partials").apply { mkdirs() }
    private val torrentsDir = File(app.filesDir, "torrents").apply { mkdirs() }
    private val torrents = TorrentClient()

    private val _jobs = MutableStateFlow(store.load())
    val jobs: StateFlow<List<DownloadJob>> = _jobs.asStateFlow()

    fun find(id: String): DownloadJob? = _jobs.value.firstOrNull { it.id == id }

    /** Adds a magnet link as a torrent job; an existing job for the same info hash is reused. */
    fun addMagnet(raw: String): String? {
        val magnet = Format.normalizeMagnet(raw) ?: return null
        val hash = Format.magnetInfoHash(magnet) ?: return null
        _jobs.value.firstOrNull { it.kind == JobKind.TORRENT && it.infoHash.equals(hash, ignoreCase = true) }?.let { existing ->
            if (existing.status == Status.PAUSED || existing.status == Status.FAILED) start(existing.id)
            return existing.id
        }
        val job = DownloadJob(
            id = UUID.randomUUID().toString(),
            url = magnet,
            name = Format.magnetName(magnet) ?: "Magnet download",
            kind = JobKind.TORRENT,
            infoHash = hash,
        )
        _jobs.update { listOf(job) + it }
        persist()
        start(job.id)
        return job.id
    }

    fun add(rawUrl: String): String? {
        val url = Format.normalizeUrl(rawUrl) ?: return null
        val job = DownloadJob(id = UUID.randomUUID().toString(), url = url, name = Format.fileNameFrom(url))
        _jobs.update { listOf(job) + it }
        persist()
        start(job.id)
        return job.id
    }

    fun start(id: String) {
        synchronized(lock) {
            val existing = handles[id]
            if (existing?.isActive == true) return
            val job = find(id) ?: return
            if (job.status == Status.DONE) return
            update(id) { it.copy(status = Status.DOWNLOADING, error = null) }
            DownloadService.ensure(app)
            lateinit var coro: Job
            coro = scope.launch(start = CoroutineStart.LAZY) {
                try {
                    existing?.join()
                    if (job.kind == JobKind.TORRENT) runTorrent(id) else runJob(id)
                } catch (_: CancellationException) {
                    // pause() already switched the job to PAUSED and persisted the last segment state
                } catch (t: Throwable) {
                    // A cancelled run ends with a socket error; pause() already set PAUSED. Only a live run is a failure.
                    if (isActive) update(id) { it.copy(status = Status.FAILED, speed = 0L, peers = 0, error = describe(t)) }
                } finally {
                    onFinished(id, coro)
                }
            }
            handles[id] = coro
            coro.start()
        }
    }

    fun pause(id: String) {
        update(id) { if (it.isActive) it.copy(status = Status.PAUSED, speed = 0L, peers = 0) else it }
        synchronized(lock) { handles[id]?.cancel() }
        // A live libtorrent handle keeps downloading unless paused; pauseIf skips when the job was resumed meanwhile.
        if (find(id)?.kind == JobKind.TORRENT) scope.launch(Dispatchers.IO) { torrents.pauseIf(id) { find(id)?.status == Status.PAUSED } }
        syncService()
    }

    fun remove(id: String) {
        synchronized(lock) { handles.remove(id)?.cancel() }
        val job = find(id) ?: return
        _jobs.update { list -> list.filterNot { it.id == id } }
        persist()
        if (job.kind == JobKind.TORRENT) {
            scope.launch(Dispatchers.IO) {
                torrents.remove(id)
                torrentsDir.resolve(id).deleteRecursively()
            }
        } else if (job.status != Status.DONE) {
            // A finished download stays in Downloads/Saral; removing the row only forgets it.
            partialsDir.resolve("$id.part").delete()
        }
        syncService()
    }

    private fun onFinished(id: String, coro: Job) {
        synchronized(lock) { if (handles[id] === coro) handles.remove(id) }
        persist()
        syncService()
    }

    private fun syncService() {
        if (_jobs.value.none { it.isActive }) DownloadService.stop(app)
        // No torrent downloading: release the libtorrent session; a paused job re-adds its magnet on resume.
        if (_jobs.value.none { it.kind == JobKind.TORRENT && it.isActive }) {
            scope.launch(Dispatchers.IO) {
                torrents.stopIfUnused { _jobs.value.any { it.kind == JobKind.TORRENT && it.isActive } }
            }
        }
    }

    private fun update(id: String, transform: (DownloadJob) -> DownloadJob): DownloadJob? {
        var result: DownloadJob? = null
        _jobs.update { list ->
            list.map { j -> if (j.id == id) transform(j).also { result = it } else j }
        }
        persist()
        return result
    }

    private fun persist() = store.save(_jobs.value)

    // ---- download pipeline ------------------------------------------------------------------

    private suspend fun runJob(id: String) = withContext(Dispatchers.IO) {
        var job = find(id) ?: return@withContext
        val tmp = partialsDir.resolve("$id.part")

        if (job.segments.isEmpty() && job.total <= 0) {
            val p = probe(job.url)
            job = update(id) { j ->
                j.copy(
                    url = p.url,
                    total = p.total,
                    etag = p.etag,
                    mime = p.mime,
                    name = if (j.name == "download") Format.fileNameFrom(p.url, p.disposition) else j.name,
                )
            } ?: return@withContext
            if (p.acceptRanges && p.total >= MIN_SEGMENTED) {
                job = update(id) { it.copy(segments = planSegments(p.total)) } ?: return@withContext
            }
        }
        if (job.segments.isNotEmpty()) runSegmented(id, job, tmp) else runSingle(id, job, tmp)
        finish(id, tmp)
    }

    private data class Probe(
        val url: String,
        val total: Long,
        val acceptRanges: Boolean,
        val etag: String?,
        val mime: String?,
        val disposition: String?,
    )

    private fun probe(url: String): Probe {
        val conn = open(url, range = "0-0")
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw HttpException(code)
            val etag = conn.getHeaderField("ETag")
            val mime = conn.contentType?.substringBefore(';')?.trim()
            val disposition = conn.getHeaderField("Content-Disposition")
            val finalUrl = conn.url.toString()
            return if (code == 206) {
                val total = Regex("/(\\d+)\\s*$").find(conn.getHeaderField("Content-Range") ?: "")?.groupValues?.get(1)?.toLongOrNull() ?: -1L
                Probe(finalUrl, total, true, etag, mime, disposition)
            } else {
                Probe(finalUrl, conn.contentLengthLong.takeIf { it >= 0 } ?: -1L, false, etag, mime, disposition)
            }
        } finally {
            conn.disconnect()
        }
    }

    private fun open(url: String, range: String? = null, ifRange: String? = null): HttpURLConnection {
        var current = url
        var hops = 0
        while (true) {
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 15_000
                readTimeout = 30_000
                setRequestProperty("User-Agent", USER_AGENT)
                // Byte offsets must line up with the file; never let the server compress the body.
                setRequestProperty("Accept-Encoding", "identity")
                if (range != null) setRequestProperty("Range", "bytes=$range")
                if (ifRange != null) setRequestProperty("If-Range", ifRange)
            }
            val code = conn.responseCode
            val location = if (code in 301..308) conn.getHeaderField("Location") else null
            if (location != null && hops < 5) {
                conn.disconnect()
                current = URL(URL(current), location).toString()
                hops++
                continue
            }
            return conn
        }
    }

    private fun planSegments(total: Long): List<Segment> {
        val n = min(MAX_CONNECTIONS.toLong(), maxOf(1L, (total + MIN_SEGMENT - 1) / MIN_SEGMENT)).toInt()
        val parts = mutableListOf<Segment>()
        var start = 0L
        for (i in 0 until n) {
            val size = total / n + if (i < total % n) 1 else 0
            if (size <= 0) continue
            parts += Segment(start, start + size - 1)
            start += size
        }
        return parts
    }

    private suspend fun runSegmented(id: String, job: DownloadJob, tmp: File) = coroutineScope {
        val segs = job.segments
        val done = AtomicLongArray(LongArray(segs.size) { segs[it].done })
        RandomAccessFile(tmp, "rw").use { raf -> if (raf.length() != job.total) raf.setLength(job.total) }
        val meter = launch {
            var lastT = SystemClock.elapsedRealtime()
            var lastBytes = sumOf(done)
            while (true) {
                delay(500)
                val now = SystemClock.elapsedRealtime()
                val bytes = sumOf(done)
                val bps = if (now > lastT) (bytes - lastBytes) * 1000L / (now - lastT) else 0L
                lastT = now
                lastBytes = bytes
                update(id) { j ->
                    j.copy(segments = j.segments.mapIndexed { i, s -> s.copy(done = done.get(i)) }, done = bytes, speed = bps)
                }
            }
        }
        try {
            // Inner scope waits for every segment; without it the meter would be cancelled at once.
            coroutineScope {
                for ((i, seg) in segs.withIndex()) {
                    if (done.get(i) >= seg.length) continue
                    launch { downloadSegment(job, seg, done, i, tmp) }
                }
            }
        } finally {
            meter.cancel()
            withContext(NonCancellable) {
                val bytes = sumOf(done)
                update(id) { j ->
                    j.copy(segments = j.segments.mapIndexed { i, s -> s.copy(done = done.get(i)) }, done = bytes, speed = 0L)
                }
            }
        }
    }

    private fun sumOf(done: AtomicLongArray): Long {
        var s = 0L
        for (i in 0 until done.length()) s += done.get(i)
        return s
    }

    private suspend fun downloadSegment(job: DownloadJob, seg: Segment, done: AtomicLongArray, index: Int, tmp: File) {
        val start = seg.start + done.get(index)
        if (start > seg.end) return
        val conn = open(job.url, range = "$start-${seg.end}", ifRange = job.etag)
        val hook = coroutineContext[Job]?.invokeOnCompletion { runCatching { conn.disconnect() } }
        try {
            val code = conn.responseCode
            if (code == 200) throw IOException("The server stopped supporting resume. Try again from the start.")
            if (code != 206) throw HttpException(code)
            val rangeStart = Regex("bytes\\s+(\\d+)-").find(conn.getHeaderField("Content-Range") ?: "")?.groupValues?.get(1)?.toLongOrNull()
            if (rangeStart != start) throw IOException("The server sent an unexpected byte range.")
            RandomAccessFile(tmp, "rw").use { raf ->
                raf.seek(start)
                conn.inputStream.use { input ->
                    val buf = ByteArray(64 * 1024)
                    var pos = start
                    while (pos <= seg.end && coroutineContext.isActive) {
                        val n = input.read(buf, 0, min(buf.size.toLong(), seg.end - pos + 1).toInt())
                        if (n < 0) break
                        raf.write(buf, 0, n)
                        pos += n
                        done.set(index, pos - seg.start)
                    }
                    if (!coroutineContext.isActive) throw CancellationException()
                    if (pos <= seg.end) throw IOException("The connection closed before the file finished.")
                }
            }
        } finally {
            hook?.dispose()
            conn.disconnect()
        }
    }

    // Servers that ignore ranges have no resume: a paused single-stream job restarts from zero.
    private suspend fun runSingle(id: String, job: DownloadJob, tmp: File) {
        val conn = open(job.url)
        val hook = coroutineContext[Job]?.invokeOnCompletion { runCatching { conn.disconnect() } }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw HttpException(code)
            val knownTotal = conn.contentLengthLong.takeIf { it >= 0 } ?: job.total
            RandomAccessFile(tmp, "rw").use { raf ->
                raf.setLength(0)
                raf.seek(0)
                conn.inputStream.use { input ->
                    val buf = ByteArray(64 * 1024)
                    var done = 0L
                    var lastT = SystemClock.elapsedRealtime()
                    var lastBytes = 0L
                    var lastEmit = 0L
                    while (coroutineContext.isActive) {
                        val n = input.read(buf)
                        if (n < 0) break
                        raf.write(buf, 0, n)
                        done += n
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastEmit >= 400) {
                            val bps = if (now > lastT) (done - lastBytes) * 1000L / (now - lastT) else 0L
                            lastT = now
                            lastBytes = done
                            lastEmit = now
                            update(id) { it.copy(done = done, total = knownTotal, speed = bps) }
                        }
                    }
                    if (!coroutineContext.isActive) throw CancellationException()
                    update(id) { it.copy(done = done, total = if (knownTotal > 0) knownTotal else done, speed = 0L) }
                }
            }
        } finally {
            hook?.dispose()
            conn.disconnect()
        }
    }

    private suspend fun finish(id: String, tmp: File) = withContext(Dispatchers.IO) {
        val job = find(id) ?: return@withContext
        if (!tmp.exists()) throw IOException("The partial file disappeared. Try again.")
        val uri = saveToDownloads(job.name, "${Environment.DIRECTORY_DOWNLOADS}/Saral", mimeFor(job)) { FileInputStream(tmp) }
        tmp.delete()
        val finished = update(id) {
            it.copy(status = Status.DONE, uri = uri.toString(), speed = 0L, error = null, done = if (it.total > 0) it.total else it.done)
        } ?: job
        runCatching { DownloadService.notifyDone(app, finished.name, uri) }
    }

    private fun saveToDownloads(displayName: String, relativePath: String, mime: String, open: () -> InputStream): Uri {
        var tries = 0
        while (true) {
            try {
                return saveOnce(displayName, relativePath, mime, open)
            } catch (e: SQLiteConstraintException) {
                // A row left behind for a file deleted outside MediaStore still holds the target path
                // ("UNIQUE constraint failed: files._data"); the failed attempt's file is already on
                // disk, so the next try gets the next free name.
                if (++tries >= SAVE_ATTEMPTS) throw e
            }
        }
    }

    private fun saveOnce(displayName: String, relativePath: String, mime: String, open: () -> InputStream): Uri {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("Couldn't save the file to Downloads.")
        try {
            val out = resolver.openOutputStream(uri) ?: throw IOException("Couldn't save the file to Downloads.")
            out.use { o -> open().use { it.copyTo(o) } }
            resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (t: Throwable) {
            runCatching { resolver.delete(uri, null, null) }
            throw t
        }
        return uri
    }

    private fun mimeFor(job: DownloadJob): String = mimeFromName(job.name, job.mime)

    private fun mimeFromName(name: String, fallback: String? = null): String {
        val ext = name.substringAfterLast('.', "").lowercase(Locale.US)
        val fromExt = if (ext.isNotEmpty()) MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) else null
        return fromExt ?: fallback?.takeIf { it != "application/octet-stream" } ?: "application/octet-stream"
    }

    // ---- BitTorrent -------------------------------------------------------------------------

    private suspend fun runTorrent(id: String) = withContext(Dispatchers.IO) {
        val job = find(id) ?: return@withContext
        val dir = torrentsDir.resolve(id)
        if (!torrents.resume(id)) {
            dir.mkdirs()
            if (!torrents.add(id, job.url, dir)) throw IllegalArgumentException("bad magnet")
        }
        while (coroutineContext.isActive) {
            delay(500)
            val st = torrents.status(id) ?: continue
            if (st.errorCode().isError()) throw IOException(TORRENT_FAILED)
            if (!st.hasMetadata()) {
                update(id) { j -> if (j.status != Status.DOWNLOADING) j else j.copy(total = -1, done = 0, speed = 0, peers = st.numPeers()) }
                continue
            }
            if (st.isFinished) {
                finishTorrent(id, job.name, dir, st)
                return@withContext
            }
            val name = Format.sanitizeFileName(st.name().ifBlank { job.name })
            update(id) { j ->
                if (j.status != Status.DOWNLOADING) j
                else j.copy(
                    name = name,
                    total = st.totalWanted(),
                    done = st.totalWantedDone(),
                    speed = st.downloadRate().toLong(),
                    peers = st.numPeers(),
                )
            }
        }
    }

    /** Stops seeding, copies every finished file into Downloads/Saral (keeping the torrent's folders) and marks DONE. */
    private suspend fun finishTorrent(id: String, fallbackName: String, dir: File, st: TorrentStatus) = withContext(Dispatchers.IO) {
        if (find(id) == null) return@withContext
        torrents.remove(id)
        val files = dir.walkTopDown().filter { it.isFile }.sortedBy { it.path }.toList()
        if (files.isEmpty()) throw IOException(TORRENT_FAILED)
        val multi = !(files.size == 1 && files[0].parentFile == dir)
        val saved = mutableListOf<Uri>()
        var savedBytes = 0L
        try {
            for (f in files) {
                // remove() cancels this coroutine; it has no suspension point, so check at each file.
                if (!coroutineContext.isActive || find(id) == null) throw CancellationException("job removed")
                val rel = f.relativeTo(dir).invariantSeparatorsPath
                val relativePath = if (!multi) {
                    "${Environment.DIRECTORY_DOWNLOADS}/Saral"
                } else {
                    val top = Format.sanitizeFileName(rel.substringBefore('/'))
                    val subDir = rel.substringAfter('/', "").substringBeforeLast('/', "")
                    val cleanSub = subDir.split('/').filter { it.isNotEmpty() }.joinToString("/") { Format.sanitizeFileName(it) }
                    listOf(Environment.DIRECTORY_DOWNLOADS, "Saral", top, cleanSub).filter { it.isNotEmpty() }.joinToString("/")
                }
                val displayName = Format.sanitizeFileName(f.name)
                saved += saveToDownloads(displayName, relativePath, mimeFromName(displayName)) { FileInputStream(f) }
                savedBytes += f.length()
            }
        } catch (t: Throwable) {
            // The job was removed or a file failed: take back what this run already put in Downloads.
            saved.forEach { runCatching { resolver.delete(it, null, null) } }
            throw t
        }
        val uri = saved.firstOrNull() ?: throw IOException(TORRENT_FAILED)
        dir.deleteRecursively()
        val wanted = st.totalWanted().takeIf { it > 0 } ?: savedBytes
        val finished = update(id) {
            it.copy(
                name = it.name.ifBlank { fallbackName },
                status = Status.DONE,
                uri = uri.toString(),
                speed = 0L,
                peers = 0,
                error = null,
                total = wanted,
                done = wanted,
                mime = mimeFromName(Format.sanitizeFileName(files[0].name)),
            )
        } ?: return@withContext
        runCatching { DownloadService.notifyDone(app, finished.name, uri) }
    }

    private fun describe(t: Throwable): String = when (t) {
        is UnknownHostException -> "Can't find that server. Check the link or your connection."
        is SocketTimeoutException -> "The server took too long to respond."
        is SSLException -> "The secure connection failed."
        is HttpException -> "The server returned HTTP ${t.code}."
        is IllegalArgumentException -> TORRENT_FAILED
        is IOException -> t.message?.takeIf { it.isNotBlank() && it.length < 120 } ?: "Network error. Try again."
        else -> "Download failed. Try again."
    }

    companion object {
        const val MAX_CONNECTIONS = 4
        private const val MIN_SEGMENTED = 1024L * 1024L
        private const val MIN_SEGMENT = 256L * 1024L
        private const val USER_AGENT = "SaralDownloadManager/1.0 (Android)"
        private const val TORRENT_FAILED = "This magnet link couldn't be downloaded. Try again."
        private const val SAVE_ATTEMPTS = 8
    }
}
