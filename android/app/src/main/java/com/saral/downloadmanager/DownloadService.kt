package com.saral.downloadmanager

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/** Keeps the process alive while downloads run and mirrors their progress into a notification. */
class DownloadService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var foregroundStarted = false

    override fun onCreate() {
        super.onCreate()
        createChannels(this)
        val engine = (application as SaralApp).engine
        scope.launch {
            engine.jobs.collect { jobs ->
                val active = jobs.filter { it.isActive }
                if (active.isEmpty()) {
                    ServiceCompat.stopForeground(this@DownloadService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelf()
                } else {
                    val n = progressNotification(active)
                    if (!foregroundStarted) {
                        ServiceCompat.startForeground(this@DownloadService, NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
                        foregroundStarted = true
                    } else {
                        notify(this@DownloadService, NOTIF_ID, n)
                    }
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_NOT_STICKY

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun progressNotification(active: List<DownloadJob>): Notification {
        val allKnown = active.all { it.total > 0 }
        val total = if (allKnown) active.sumOf { it.total } else -1L
        val done = active.sumOf { it.done }
        val title: String
        val text: String
        if (active.size == 1) {
            val j = active[0]
            title = j.name
            val speed = Format.speed(j.speed)
            text = when {
                j.total > 0 -> {
                    val eta = Format.eta(j.total - j.done, j.speed)
                    when {
                        speed.isEmpty() -> getString(R.string.notif_percent, j.percent)
                        eta.isEmpty() -> getString(R.string.notif_progress, j.percent, speed)
                        else -> getString(R.string.notif_progress_eta, j.percent, speed, eta)
                    }
                }
                else -> {
                    val base = getString(R.string.status_downloaded, Format.bytes(j.done))
                    if (speed.isEmpty()) base else "$base · $speed"
                }
            }
        } else {
            title = getString(R.string.notif_n_files, active.size)
            text = if (total > 0) getString(R.string.notif_progress, Format.percent(done, total), Format.bytes(done)) else getString(R.string.status_downloaded, Format.bytes(done))
        }
        val indeterminate = total <= 0
        return NotificationCompat.Builder(this, CHANNEL_PROGRESS)
            .setSmallIcon(R.drawable.ic_stat_download)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openAppIntent(this))
            .setProgress(if (indeterminate) 0 else 100, if (indeterminate) 0 else Format.percent(done, total), indeterminate)
            .build()
    }

    companion object {
        private const val NOTIF_ID = 1001
        private const val CHANNEL_PROGRESS = "downloads_progress"
        private const val CHANNEL_DONE = "downloads_done"

        fun ensure(context: Context) {
            runCatching {
                ContextCompat.startForegroundService(context, Intent(context, DownloadService::class.java))
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, DownloadService::class.java))
        }

        private fun openAppIntent(context: Context): PendingIntent {
            val intent = Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }

        fun createChannels(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_PROGRESS, context.getString(R.string.channel_progress), NotificationManager.IMPORTANCE_LOW).apply {
                    description = context.getString(R.string.channel_progress_desc)
                    setShowBadge(false)
                }
            )
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_DONE, context.getString(R.string.channel_done), NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = context.getString(R.string.channel_done_desc)
                }
            )
        }

        @SuppressLint("MissingPermission")
        private fun notify(context: Context, id: Int, notification: Notification) {
            runCatching { NotificationManagerCompat.from(context).notify(id, notification) }
        }

        fun notifyDone(context: Context, name: String, uri: Uri) {
            createChannels(context)
            val nm = NotificationManagerCompat.from(context)
            if (!nm.areNotificationsEnabled()) return
            val view = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, context.contentResolver.getType(uri) ?: "*/*")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            val viewPi = PendingIntent.getActivity(context, 1, view, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val n = NotificationCompat.Builder(context, CHANNEL_DONE)
                .setSmallIcon(R.drawable.ic_stat_download)
                .setContentTitle(context.getString(R.string.notif_done_title))
                .setContentText(name)
                .setAutoCancel(true)
                .setContentIntent(viewPi)
                .build()
            notify(context, name.hashCode(), n)
        }
    }
}
