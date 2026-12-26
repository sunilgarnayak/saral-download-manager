package com.saral.downloadmanager

import android.content.Context
import org.json.JSONArray
import java.io.File

/** Persists the job list to filesDir/jobs.json with an atomic replace. */
class JobStore(context: Context) {
    private val file = File(context.filesDir, "jobs.json")

    fun load(): List<DownloadJob> {
        if (!file.exists()) return emptyList()
        return runCatching {
            val arr = JSONArray(file.readText())
            (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.let { o -> runCatching { DownloadJob.fromJson(o) }.getOrNull() }
            }
        }.getOrDefault(emptyList())
    }

    @Synchronized
    fun save(jobs: List<DownloadJob>) {
        runCatching {
            val tmp = File(file.parentFile, "jobs.json.tmp")
            tmp.writeText(JSONArray().apply { jobs.forEach { put(it.toJson()) } }.toString())
            if (!tmp.renameTo(file)) {
                file.delete()
                tmp.renameTo(file)
            }
        }
    }
}
