package com.saral.downloadmanager

import org.libtorrent4j.AddTorrentParams
import org.libtorrent4j.AlertListener
import org.libtorrent4j.SessionManager
import org.libtorrent4j.SessionParams
import org.libtorrent4j.TorrentFlags
import org.libtorrent4j.TorrentHandle
import org.libtorrent4j.TorrentStatus
import org.libtorrent4j.alerts.AddTorrentAlert
import org.libtorrent4j.alerts.Alert
import org.libtorrent4j.alerts.AlertType
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * Thin wrapper around one libtorrent session; owns handles only, job state lives in DownloadEngine.
 * Blocking calls (start/add/stop) run on the caller's IO thread. The alert listener runs on
 * libtorrent's thread and only touches the concurrent maps, so stop() can join it safely.
 */
class TorrentClient {
    private var session: SessionManager? = null
    @Volatile private var running = false
    private val handles = ConcurrentHashMap<String, TorrentHandle>()
    private val pending = ConcurrentHashMap<String, String>() // handle hash hex -> job id, until ADD_TORRENT

    private val listener = object : AlertListener {
        override fun types(): IntArray = intArrayOf(AlertType.ADD_TORRENT.swig())

        override fun alert(alert: Alert<*>) {
            runCatching {
                val added = alert as? AddTorrentAlert ?: return
                val jobId = pending.remove(added.handle().infoHash().toHex()) ?: return
                if (running) handles.putIfAbsent(jobId, added.handle())
            }
        }
    }

    /** Adds the magnet to the session; false when libtorrent cannot parse it. */
    @Synchronized
    fun add(jobId: String, magnet: String, saveDir: File): Boolean {
        if (handles[jobId]?.isValid() == true) return true
        val hash = runCatching { AddTorrentParams.parseMagnetUri(magnet).infoHashes.best }.getOrNull() ?: return false
        val mgr = session ?: runCatching {
            SessionManager().also {
                it.addListener(listener)
                it.start(SessionParams())
            }
        }.getOrNull() ?: return false
        session = mgr
        running = true
        val key = hash.toHex()
        pending[key] = jobId
        val added = runCatching { mgr.download(magnet, saveDir, TorrentFlags.AUTO_MANAGED) }
        if (added.isFailure) {
            pending.remove(key)
            return false
        }
        // Usually the handle only exists after the ADD_TORRENT alert; attach now if it is already there.
        val handle = runCatching { mgr.find(hash) }.getOrNull()
        if (handle != null && pending.remove(key) != null) handles.putIfAbsent(jobId, handle)
        return true
    }

    /** Resumes a live handle (paused in this process); false when the caller must add the magnet again. */
    @Synchronized
    fun resume(jobId: String): Boolean {
        val handle = handles[jobId]?.takeIf { it.isValid() } ?: return false
        return runCatching { handle.resume() }.isSuccess
    }

    @Synchronized
    fun pause(jobId: String) {
        val handle = handles[jobId]?.takeIf { it.isValid() } ?: return
        runCatching { handle.pause() }
    }

    @Synchronized
    fun remove(jobId: String) {
        handles.remove(jobId)?.let { h -> runCatching { if (h.isValid()) session?.remove(h) } }
        pending.entries.removeIf { it.value == jobId }
    }

    @Synchronized
    fun status(jobId: String): TorrentStatus? {
        val handle = handles[jobId]?.takeIf { it.isValid() } ?: return null
        return runCatching { handle.status() }.getOrNull()
    }

    /** Stops the session unless another torrent is live right now (checked under the lock, so a new add wins). */
    @Synchronized
    fun stopIfUnused(isLive: () -> Boolean) {
        if (isLive()) return
        stop()
    }

    /** Ends the session and drops every handle; the next add() starts a fresh one. */
    @Synchronized
    fun stop() {
        running = false
        val mgr = session ?: return
        session = null
        runCatching { mgr.removeListener(listener) }
        runCatching { mgr.stop() }
        handles.clear()
        pending.clear()
    }
}
