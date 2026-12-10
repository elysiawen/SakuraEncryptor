package com.sakura.encryptor.core.local

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps an encrypt / decrypt job alive while the app is in the background.
 *
 * The work itself stays in the app process — a foreground service does not run
 * code of its own here. What it does is buy the process a priority the system
 * will not reclaim while the user is looking at something else, which is the
 * difference between a re-encode that finishes and one that is killed halfway
 * through a two-hour film.
 *
 * Without this, "run in the background" meant "the dialog is gone and the job is
 * running on borrowed time": Android is free to reclaim a backgrounded process
 * at any moment, and a long transcode is exactly the kind of job that gets
 * caught. The notification it posts is also the only place the progress can be
 * seen once the dialog has been dismissed.
 *
 * The notification is updated by [CryptoNotifications], which writes to the same
 * id — a foreground notification is just a notification that happens to be
 * attached to a running service, so updating it needs no round trip through
 * here.
 */
class CryptoTaskService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            // Detach rather than remove. The caller posts the completion (or
            // cancels) immediately after this call, and both use the same
            // notification id — removing it here would delete the completion
            // notification a moment after it appeared, depending on which of the
            // two the main looper got to first.
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
            stopSelf()
            return START_NOT_STICKY
        }

        val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty()
        val text = intent?.getStringExtra(EXTRA_TEXT).orEmpty()
        val notification = CryptoNotifications.buildProgress(
            context = this,
            title = title.ifBlank { CryptoNotifications.defaultTitle(this) },
            text = text,
            percent = intent?.getIntExtra(EXTRA_PERCENT, 0) ?: 0,
        )

        // The type has to be passed explicitly from API 34 on; below that the
        // platform reads it from the manifest and ignores the argument.
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }
        ServiceCompat.startForeground(this, CryptoNotifications.ID_ENCRYPT, notification, type)

        // Not sticky: a job that was interrupted is not resumed by recreating
        // the service, because the state it needs lives in the view model and is
        // gone with the process. Restarting would post a notification for work
        // that is not happening.
        return START_NOT_STICKY
    }

    companion object {
        private const val ACTION_STOP = "com.sakura.encryptor.action.STOP_CRYPTO_TASK"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_TEXT = "text"
        private const val EXTRA_PERCENT = "percent"

        /**
         * Raise the foreground notification for a job that is about to start.
         *
         * Best effort: a device that refuses the start (no notification
         * permission, a restricted background start) must not stop the job from
         * running. Losing the protection is worse than not having it, but
         * refusing to encrypt is worse still.
         */
        fun start(context: Context, title: String, text: String) {
            val intent = Intent(context, CryptoTaskService::class.java)
                .putExtra(EXTRA_TITLE, title)
                .putExtra(EXTRA_TEXT, text)
            runCatching { ContextCompat.startForegroundService(context, intent) }
        }

        fun stop(context: Context) {
            val intent = Intent(context, CryptoTaskService::class.java).setAction(ACTION_STOP)
            runCatching { context.startService(intent) }
        }
    }
}
