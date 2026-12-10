package com.freddai.shell

import android.app.Activity
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin
import kotlin.random.Random

/** Transparent, non-interactive particle layer above the shell. Draws until empty, then removes itself. Coordinates are screen pixels. */
class EffectsOverlay private constructor(context: Context) : View(context) {
    private enum class Kind { RECT, DOT, RING }
    private class P(val kind: Kind, val x: Float, val y: Float, val vx: Float, val vy: Float, val color: Int, val size: Float,
        val life: Long, val born: Long, val rot: Float = 0f, val vr: Float = 0f, val gravity: Float = 0f, val drag: Float = 0f, val to: Float = 0f, val alpha: Float = 1f)
    private val items = ArrayList<P>()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val d = resources.displayMetrics.density
    init { isClickable = false; isFocusable = false; importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO; translationZ = 400f * d }

    /** ~28 pieces fired up and to the right, with drag, gravity and tumble; gone by 900ms. */
    fun confetti(x: Float, y: Float) {
        val now = SystemClock.uptimeMillis()
        repeat(28) {
            val a = Math.toRadians(Random.nextDouble(20.0, 78.0)); val v = Random.nextFloat() * 420f + 320f
            add(P(Kind.RECT, x, y, (cos(a) * v).toFloat() * d, (-sin(a) * v).toFloat() * d, CONFETTI.random(), (Random.nextFloat() * 4f + 5f) * d,
                900, now, Random.nextFloat() * 360f, (Random.nextFloat() - 0.5f) * 900f, 700f * d, 4f))
        }
    }
    /** 6 tiny green/white sparks drifting out of a point, 700ms. */
    fun sparkles(x: Float, y: Float) {
        val now = SystemClock.uptimeMillis()
        repeat(6) { i ->
            val a = Math.PI * 2 * (i + Random.nextFloat() * 0.6) / 6; val v = (Random.nextFloat() * 40f + 55f) * d
            add(P(Kind.DOT, x, y, (cos(a) * v).toFloat(), (sin(a) * v).toFloat(), if (i % 2 == 0) 0xff82ba91.toInt() else 0xffffffff.toInt(),
                (Random.nextFloat() * 1.2f + 1.4f) * d, 600L + Random.nextInt(200), now, drag = 2.2f))
        }
    }
    /** A thin ring expanding from [fromDp] to [toDp] radius while fading from [alpha] to 0. */
    fun ring(x: Float, y: Float, color: Int, fromDp: Float = 7f, toDp: Float = 22f, ms: Long = 500, alpha: Float = 1f) =
        add(P(Kind.RING, x, y, 0f, 0f, color, fromDp * d, ms, SystemClock.uptimeMillis(), to = toDp * d, alpha = alpha))

    private fun add(p: P) { items.add(p); postInvalidateOnAnimation() }

    override fun onDraw(canvas: Canvas) {
        val now = SystemClock.uptimeMillis(); val loc = IntArray(2); getLocationOnScreen(loc)
        val it = items.iterator()
        while (it.hasNext()) {
            val p = it.next(); val ms = now - p.born; val t = ms / p.life.toFloat()
            if (t >= 1f) { it.remove(); continue }
            val s = ms / 1000f
            val fade = if (p.kind == Kind.RING) (1f - t) * p.alpha else if (t < 0.65f) 1f else (1f - t) / 0.35f
            paint.color = p.color; paint.alpha = (255 * fade.coerceIn(0f, 1f)).toInt()
            if (p.kind == Kind.RING) {
                paint.style = Paint.Style.STROKE; paint.strokeWidth = 1.5f * d
                val e = 1f - (1f - t) * (1f - t)
                canvas.drawCircle(p.x - loc[0], p.y - loc[1], p.size + (p.to - p.size) * e, paint); continue
            }
            val k = if (p.drag > 0f) (1f - exp(-p.drag * s)) / p.drag else s
            val x = p.x - loc[0] + p.vx * k; val y = p.y - loc[1] + p.vy * k + 0.5f * p.gravity * s * s
            paint.style = Paint.Style.FILL
            if (p.kind == Kind.DOT) { canvas.drawCircle(x, y, p.size * (1f - 0.5f * t), paint); continue }
            canvas.save(); canvas.translate(x, y); canvas.rotate(p.rot + p.vr * s)
            val flip = cos(s * 14f + p.rot) // tumble: width flips like a turning slip of paper
            canvas.drawRect(-p.size * flip, -p.size * 0.35f, p.size * flip, p.size * 0.35f, paint); canvas.restore()
        }
        if (items.isEmpty()) post { if (items.isEmpty()) (parent as? ViewGroup)?.removeView(this) } else postInvalidateOnAnimation()
    }
    override fun onDetachedFromWindow() { items.clear(); super.onDetachedFromWindow() }

    companion object {
        private val CONFETTI = intArrayOf(0xff86a8d4.toInt(), 0xff82ba91.toInt(), 0xffe6bf5a.toInt(), 0xffe1e1e7.toInt(), 0xffc23b4a.toInt())
        /** The shared overlay for [activity], added lazily to its content root; null when animations are off. */
        fun of(activity: Activity?): EffectsOverlay? {
            activity ?: return null
            if (!motionOn(activity)) return null
            val root = activity.findViewById<ViewGroup>(android.R.id.content) ?: return null
            for (i in 0 until root.childCount) (root.getChildAt(i) as? EffectsOverlay)?.let { return it }
            return EffectsOverlay(activity).also { root.addView(it, FrameLayout.LayoutParams(-1, -1)) }
        }
    }
}
