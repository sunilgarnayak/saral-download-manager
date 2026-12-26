package com.saral.downloadmanager

import android.app.Application

class SaralApp : Application() {
    lateinit var engine: DownloadEngine
        private set

    override fun onCreate() {
        super.onCreate()
        engine = DownloadEngine(this)
        DownloadService.createChannels(this)
    }
}
