package com.freddai.shell

import android.content.Context
import android.view.View
import android.view.Gravity
import android.widget.TextView

internal fun threadStatusLabel(status: String, unread: Boolean): String =
    when (status) { "sending" -> "Sending…"; "queued" -> "Queued"; "running" -> "Running"; "starting" -> "Starting"; "waiting" -> "Needs you"; "interrupted" -> "Interrupted"; "failed", "error" -> "Failed"; else -> if (unread) "Unread reply" else "" }

/** Celebration-only success green; dotColor("done") is unchanged. */
private const val CELEBRATE_GREEN = 0xff82ba91.toInt()
private fun isActive(status: String) = status == "running" || status == "starting"
/** Allow-list: the only value dotClass() (desktop/interrupted.ts) maps to the "Done" dot. */
private fun isDone(status: String) = status == "done"
private fun dotColor(status: String) = when (status) { "running", "starting", "sending" -> 0xffafb3bc.toInt(); "queued" -> 0xffff9500.toInt(); "waiting", "interrupted" -> 0xffff9500.toInt(); "failed", "error" -> 0xffff3b30.toInt(); else -> 0xff007aff.toInt() }

/** Done ping: dot pops 1 -> 1.6 -> 1 while turning the existing done colour, a ring and sparkles leave it, the [row] gets a green sweep, then a confirm haptic. Skipped off-screen. */
internal fun TextView.celebrate(row: View?, settle: Int, keepVisible: Boolean) {
    if (!motionOn(context) || !isAttachedToWindow) return
    val seen = android.graphics.Rect()
    if (!getGlobalVisibleRect(seen) || seen.isEmpty) { setTextColor(settle); return }
    if (text.isEmpty()) text = "●"
    val anims = ArrayList<android.animation.Animator>()
    fun tint(from: Int, to: Int, ms: Long, delay: Long = 0) = android.animation.ValueAnimator.ofObject(android.animation.ArgbEvaluator(), from, to).apply {
        duration = ms; startDelay = delay; addUpdateListener { setTextColor(it.animatedValue as Int) }; anims.add(this); start()
    }
    tint(currentTextColor, CELEBRATE_GREEN, 200)
    animate().cancel()
    animate().scaleX(1.6f).scaleY(1.6f).setDuration(160).setInterpolator(android.view.animation.DecelerateInterpolator()).withEndAction {
        animate().scaleX(1f).scaleY(1f).setDuration(260).setInterpolator(android.view.animation.OvershootInterpolator(2.5f)).start()
    }.start()
    tint(CELEBRATE_GREEN, settle, 500, 900)
    if (!keepVisible) animate().setStartDelay(1400).alpha(0f).setDuration(300).withEndAction { text = ""; alpha = 1f }
    fxAtCenter { x, y -> ring(x, y, CELEBRATE_GREEN); sparkles(x, y) }
    row?.sweep(CELEBRATE_GREEN)
    confirmHaptic()
    addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {}
        override fun onViewDetachedFromWindow(v: View) { anims.forEach { it.cancel() }; animate().cancel(); scaleX = 1f; scaleY = 1f; removeOnAttachStateChangeListener(this) }
    })
}

/** [previous] is the status last bound for this thread (null on the first bind after process start): a change animates colour, running -> done celebrates. */
internal fun threadStatusIndicator(host: Context, status: String, unread: Boolean, previous: String? = null, row: View? = null): TextView {
    val spoken = threadStatusLabel(status, unread)
    val changed = previous != null && previous != status && motionOn(host)
    val celebrate = changed && isActive(previous!!) && isDone(status)
    val dot = TextView(host).apply {
            text = if (spoken.isEmpty()) "" else "●"; textSize = 12f; gravity = Gravity.CENTER
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            setTextColor(if (changed) dotColor(previous!!) else dotColor(status))
        }
    if (celebrate) dot.post { dot.celebrate(row, dotColor(status), spoken.isNotEmpty()) }
    else if (changed) dot.post {
        if (dot.isAttachedToWindow) android.animation.ValueAnimator.ofObject(android.animation.ArgbEvaluator(), dotColor(previous!!), dotColor(status)).apply {
            duration = 200; addUpdateListener { dot.setTextColor(it.animatedValue as Int) }
            dot.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
                override fun onViewAttachedToWindow(v: View) {}
                override fun onViewDetachedFromWindow(v: View) { cancel(); dot.removeOnAttachStateChangeListener(this) }
            }); start()
        } else dot.setTextColor(dotColor(status))
    }
        if (status == "running" || status == "starting" || status == "sending") dot.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            private var pulse: android.animation.ObjectAnimator? = null
            override fun onViewAttachedToWindow(view: View) {
                if (android.provider.Settings.Global.getFloat(host.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f) return
                pulse = android.animation.ObjectAnimator.ofFloat(view, "alpha", 1f, 0.4f).apply { duration = 900; repeatCount = android.animation.ValueAnimator.INFINITE; repeatMode = android.animation.ValueAnimator.REVERSE; start() }
            }
            override fun onViewDetachedFromWindow(view: View) { pulse?.cancel(); pulse = null }
        })
    return dot
}
