package com.sakura.encryptor.core.local

import com.sakura.encryptor.R
import com.sakura.encryptor.ui.i18n.t

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.sakura.encryptor.MainActivity

/**
 * Lightweight progress notifications for long-running encrypt / decrypt jobs.
 *
 * Notification permission is optional: when it is missing the calls simply do
 * nothing and the in-app progress UI remains the source of truth.
 *
 * The permission is not requested anywhere automatically — an encrypt is not the
 * moment to interrupt the user with a system dialog. Instead the interface asks
 * once, when the job is sent to the background, because that is the only moment
 * the notification is the sole way to see progress.
 */
class CryptoNotifications(private val context: Context) {

    companion object {
        private const val CHANNEL_ID = "crypto_tasks"
        const val ID_ENCRYPT = 4101
        const val ID_DECRYPT = 4102

        /** Wording for a job that has not named itself yet. */
        fun defaultTitle(context: Context): String = t(R.string.local_encryption_tasks)

        /**
         * Build the ongoing progress notification.
         *
         * Public and static because the foreground service has to hand a
         * notification to the platform *before* the service counts as started,
         * and it cannot go through an instance that was created for the activity.
         *
         * Tapping it returns to the app rather than doing nothing: a
         * notification the user cannot act on is a dead end, and the job it
         * describes is one they may well want to watch.
         */
        fun buildProgress(
            context: Context,
            title: String,
            text: String,
            percent: Int,
        ): Notification {
            ensureChannel(context)
            val open = PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle(title)
                .setContentText(text)
                .setProgress(100, percent.coerceIn(0, 100), false)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(open)
                .build()
        }

        private fun ensureChannel(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(
                CHANNEL_ID,
                t(R.string.local_encryption_tasks),
                NotificationManager.IMPORTANCE_LOW,
            ).apply { description = t(R.string.local_file_encryption_decryption_progress) }
            manager.createNotificationChannel(channel)
        }
    }

    private val manager = NotificationManagerCompat.from(context)

    init {
        ensureChannel(context)
    }

    private fun canNotify(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    fun progress(id: Int, title: String, text: String, percent: Int) {
        if (!canNotify()) return
        runCatching { manager.notify(id, buildProgress(context, title, text, percent)) }
    }

    fun finished(id: Int, title: String, text: String) {
        if (!canNotify()) return
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(false)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .build()
        runCatching { manager.notify(id, notification) }
    }

    fun cancel(id: Int) = runCatching { manager.cancel(id) }.let { }
}
