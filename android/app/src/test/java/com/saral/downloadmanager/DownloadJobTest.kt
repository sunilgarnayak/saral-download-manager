package com.saral.downloadmanager

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DownloadJobTest {
    @Test
    fun torrentFieldsRoundTrip() {
        val job = DownloadJob(
            id = "1",
            url = "magnet:?xt=urn:btih:" + "a".repeat(40),
            name = "Magnet download",
            status = Status.PAUSED,
            kind = JobKind.TORRENT,
            infoHash = "a".repeat(40),
            peers = 3,
        )
        val back = DownloadJob.fromJson(job.toJson())
        assertEquals(job.copy(peers = 0), back)
        assertEquals(JobKind.TORRENT, back.kind)
        assertEquals("a".repeat(40), back.infoHash)
    }

    @Test
    fun legacyJsonLoadsAsHttp() {
        val legacy = JSONObject().put("id", "1").put("url", "https://e.com/f.bin").put("name", "f.bin").put("status", "DONE")
        val job = DownloadJob.fromJson(legacy)
        assertEquals(JobKind.HTTP, job.kind)
        assertNull(job.infoHash)
        assertEquals(0, job.peers)
    }
}
