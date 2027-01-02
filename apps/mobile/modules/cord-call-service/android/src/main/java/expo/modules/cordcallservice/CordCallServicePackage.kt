package expo.modules.cordcallservice

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import expo.modules.core.interfaces.Package
import expo.modules.core.interfaces.ReactActivityLifecycleListener

/**
 * Cold start from a ring's full-screen intent: show over the lock screen when the activity is
 * created, not once JS has loaded. JS turns it off again when the incoming or call screen ends
 * (ringPlatform.setShowWhenLocked(false)); warm starts go through the module's OnNewIntent.
 *
 * When Android closed the app but kept it in Recents, it makes the old activity again with its old
 * intent and hands over the ring as a new intent before the first resume. JS is not loaded yet, so
 * the module never hears of it: it is handled here, or the ring stays behind the lock screen.
 */
class CordCallServicePackage : Package {
  override fun createReactActivityLifecycleListeners(
    activityContext: Context?,
  ): List<ReactActivityLifecycleListener> = listOf(
    object : ReactActivityLifecycleListener {
      private var resumedOnce = false

      override fun onCreate(activity: Activity, savedInstanceState: Bundle?) {
        // A recreated activity (rotation, process restore) keeps the old ring intent: skip it.
        if (savedInstanceState == null && Ring.isRingIntent(activity.intent)) {
          Ring.showWhenLocked(activity, true)
        }
      }

      override fun onNewIntent(intent: Intent?): Boolean {
        val activity = activityContext as? Activity
        if (resumedOnce || activity == null || intent == null) return false
        // The link JS opens with: the ring or the chat that was tapped, not the old intent.
        activity.intent = intent
        // Off for anything else: onCreate may have turned it on for an old ring's link.
        Ring.showWhenLocked(activity, Ring.isRingIntent(intent))
        return false
      }

      override fun onResume(activity: Activity) {
        resumedOnce = true
      }
    },
  )
}
