package com.saral.downloadmanager

import org.libtorrent4j.AddTorrentParams
import org.libtorrent4j.SessionManager
import org.libtorrent4j.SessionParams
import org.libtorrent4j.TorrentFlags
import org.libtorrent4j.TorrentHandle
import org.libtorrent4j.TorrentStatus
import org.libtorrent4j.swig.settings_pack
import java.io.File

/**
 * Thin wrapper around one libtorrent session; owns handles only, job state lives in DownloadEngine.
 * Every native call runs on the caller's IO thread under this object's lock.
 */
class TorrentClient {
    private var session: SessionManager? = null
    private val handles = HashMap<String, TorrentHandle>()

    /** Adds the magnet to the session; false when libtorrent cannot parse or register it. */
    @Synchronized
    fun add(jobId: String, magnet: String, saveDir: File): Boolean {
        if (handles[jobId]?.isValid() == true) return true
        val hash = runCatching { AddTorrentParams.parseMagnetUri(magnet).infoHashes.best }.getOrNull() ?: return false
        val mgr = session ?: runCatching {
            SessionManager().also {
                it.start(SessionParams().also { params ->
                    // uTP stalls behind carrier and emulator NAT; TCP stays reliable for bulk downloads.
                    params.settings.setBoolean(settings_pack.bool_types.enable_outgoing_utp.swigValue(), false)
                    params.settings.setBoolean(settings_pack.bool_types.enable_incoming_utp.swigValue(), false)
                })
            }
        }.getOrNull() ?: return false
        session = mgr
        if (runCatching { mgr.download(magnet, saveDir, TorrentFlags.AUTO_MANAGED) }.isFailure) return false
        // find() returns an owned handle; alert handles are borrowed and dangle once the alert is gone.
        // The session registers the torrent synchronously, so the handle is available right away.
        val handle = runCatching { mgr.find(hash) }.getOrNull() ?: return false
        handles[jobId] = handle
        return true
    }

    /** Resumes a live handle (paused in this process); false when the caller must add the magnet again. */
    @Synchronized
    fun resume(jobId: String): Boolean {
        val handle = handles[jobId]?.takeIf { it.isValid() } ?: return false
        return runCatching { handle.resume() }.isSuccess
    }

    /** Pauses a live handle only while the caller still wants it paused (checked under the lock, so a resume wins). */
    @Synchronized
    fun pauseIf(jobId: String, shouldPause: () -> Boolean) {
        if (!shouldPause()) return
        val handle = handles[jobId]?.takeIf { it.isValid() } ?: return
        runCatching { handle.pause() }
    }

    @Synchronized
    fun remove(jobId: String) {
        handles.remove(jobId)?.let { h -> runCatching { if (h.isValid()) session?.remove(h) } }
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
        val mgr = session ?: return
        session = null
        runCatching { mgr.stop() }
        handles.clear()
    }
}
