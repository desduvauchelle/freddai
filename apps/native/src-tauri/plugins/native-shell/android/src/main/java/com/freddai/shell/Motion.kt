package com.freddai.shell

import android.animation.ValueAnimator
import android.app.Activity
import android.content.Context
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.view.animation.PathInterpolator

/** Every new motion is gated here: system animators on and the animator scale non-zero. */
internal fun motionOn(context: Context): Boolean =
    (android.os.Build.VERSION.SDK_INT < 26 || ValueAnimator.areAnimatorsEnabled()) &&
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) != 0f

/** Exits are quicker than enters: ease-in that leaves fast (FastOutLinearIn). */
internal fun fastOutLinearIn() = PathInterpolator(0.4f, 0f, 1f, 1f)

internal fun View.confirmHaptic() =
    performHapticFeedback(if (android.os.Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.CONTEXT_CLICK)

/** Press feel: shrink to [to] in 90ms on DOWN, spring back with overshoot in 200ms on UP/CANCEL. */
internal fun View.pressFeel(action: Int, to: Float) {
    if (!motionOn(context)) return
    when (action) {
        MotionEvent.ACTION_DOWN -> { animate().cancel(); animate().scaleX(to).scaleY(to).setDuration(90).setInterpolator(DecelerateInterpolator()).start() }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> { animate().cancel(); animate().scaleX(1f).scaleY(1f).setDuration(200).setInterpolator(OvershootInterpolator(1.5f)).start() }
    }
}

/** Non-consuming touch listener giving the press feel; clicks, long-presses and ripples are untouched. */
@Suppress("ClickableViewAccessibility")
internal fun View.pressable(to: Float = 0.96f) = setOnTouchListener { v, e -> v.pressFeel(e.actionMasked, to); false }

/** Mic press: 0.92 -> 1.06 -> 1 over 320ms. */
internal fun View.micPop() {
    if (!motionOn(context)) return
    animate().cancel()
    fun kf(p: String) = android.animation.PropertyValuesHolder.ofKeyframe(p, android.animation.Keyframe.ofFloat(0f, 0.92f),
        android.animation.Keyframe.ofFloat(0.5f, 1.06f), android.animation.Keyframe.ofFloat(1f, 1f))
    android.animation.ObjectAnimator.ofPropertyValuesHolder(this, kf("scaleX"), kf("scaleY")).apply { duration = 320; interpolator = DecelerateInterpolator() }.start()
}

/** Runs [fx] with this view's centre in screen pixels, on the shared overlay. No-op when animators are off. */
internal fun View.fxAtCenter(fx: EffectsOverlay.(Float, Float) -> Unit) {
    val overlay = EffectsOverlay.of(context as? Activity) ?: return
    val loc = IntArray(2); getLocationOnScreen(loc)
    overlay.fx(loc[0] + width / 2f, loc[1] + height / 2f)
}

/** Soft one-shot colour band, drawn over a row and moved by changing [progress]; works regardless of bounds resets. */
internal class SweepDrawable(private val color: Int) : Drawable() {
    var progress = 0f
    private val paint = Paint()
    override fun draw(canvas: Canvas) {
        val w = bounds.width().toFloat(); val band = w * 0.55f; val x = bounds.left + (w + band) * progress - band
        paint.shader = LinearGradient(x, 0f, x + band, 0f, intArrayOf(0, color, 0), floatArrayOf(0f, 0.6f, 1f), Shader.TileMode.CLAMP)
        canvas.drawRect(bounds, paint)
    }
    override fun setAlpha(alpha: Int) {}
    override fun setColorFilter(filter: ColorFilter?) {}
    @Deprecated("Deprecated in Java") override fun getOpacity() = PixelFormat.TRANSLUCENT
}

/** 700ms left-to-right sweep as the row's foreground; removed at the end or on detach. */
internal fun View.sweep(color: Int) {
    if (!motionOn(context)) return
    val band = SweepDrawable(color); foreground = band
    val anim = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = 700; interpolator = DecelerateInterpolator(1.4f)
        addUpdateListener { band.progress = it.animatedValue as Float; invalidate() }
        addListener(object : android.animation.AnimatorListenerAdapter() {
            override fun onAnimationEnd(a: android.animation.Animator) { if (foreground === band) foreground = null }
        })
    }
    addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {}
        override fun onViewDetachedFromWindow(v: View) { anim.cancel(); removeOnAttachStateChangeListener(this) }
    })
    anim.start()
}
