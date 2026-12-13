package com.veilbird.client

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.view.View
import android.view.animation.LinearInterpolator
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.hypot
import kotlin.math.min
import kotlin.math.sqrt

/** Graphite Violet palette shared by the connection screen, account and globe. */
object Palette {
    const val theme = "graphite-violet"
    val connected = Color.rgb(182, 154, 255)
    val ground = Color.rgb(20, 20, 22)
    val surface = Color.rgb(30, 30, 34)
    val raised = Color.rgb(40, 40, 46)
    val highlight = Color.rgb(43, 39, 53)
    val selected = Color.rgb(52, 52, 57)
    val text = Color.rgb(222, 222, 227)
    val secondary = Color.rgb(179, 179, 191)
    val faint = Color.rgb(153, 153, 164)
    val accent = Color.rgb(182, 154, 255)
    val onAccent = Color.rgb(20, 20, 22)
    val danger = Color.rgb(233, 133, 120)
    val fair = Color.rgb(233, 133, 120)
    /** The lamp, crop marks and sealed dots. */
    val light = Color.rgb(216, 202, 255)
    /** Past figures in charts (the accent, dimmed). */
    val past = Color.rgb(148, 132, 189)
    val hairline get() = alpha(text, 16)
    fun alpha(color: Int, alpha: Int) = Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color))
}

/**
 * The pixel language shared by every TrackNothing client: the ∅ mark on a 16×16 grid, rings of square dots
 * and the Doto dot-matrix face for figures. Same cells as scripts/brand-icons.py and the other clients.
 */
object Pixel {
    private var face: Typeface? = null
    /** Doto Black (SIL OFL), Latin only: wordmark, timers, totals and country codes. */
    fun font(context: Context): Typeface = face ?: context.resources.getFont(R.font.doto_black).also { face = it }
    /** Cells one cell wide on a circle of [radius] in an [n]×[n] grid, each with its clockwise position from the top (0…1). */
    fun ring(n: Int, radius: Float): List<Triple<Int, Int, Float>> {
        val c = (n - 1) / 2f; val cells = ArrayList<Triple<Int, Int, Float>>()
        for (y in 0 until n) for (x in 0 until n) {
            if (abs(hypot(x - c, y - c) - radius) <= 0.55f) {
                val turn = ((Math.toDegrees(atan2((y - c).toDouble(), (x - c).toDouble())) + 450) % 360 / 360).toFloat()
                cells.add(Triple(x, y, turn))
            }
        }
        return cells
    }
    /**
     * The ∅ mark (a 100×100 box whose 8…92 span fills [size]): a heavy ring and bar, a gap where the bar crosses. From 40 dp up it
     * is filled with a halftone of dots lit from the upper left (dot size carries the light); smaller it is solid.
     * Same geometry as scripts/brand-icons.py and the other clients.
     */
    fun drawMark(canvas: Canvas, paint: Paint, left: Float, top: Float, size: Float, color: Int) {
        paint.style = Paint.Style.FILL; paint.color = color; paint.isAntiAlias = true
        // The shape spans 8…92 of its box; that span fills [size], like the web's viewBox.
        val k = size / 84f; val left = left - 8 * k; val top = top - 8 * k
        if (size >= 40 * android.content.res.Resources.getSystem().displayMetrics.density) {
            for ((x, y, r) in markDots) canvas.drawCircle(left + x * k, top + y * k, r * k, paint)
            return
        }
        val path = android.graphics.Path()
        val ao = Math.toDegrees(asin(13.0 / 37.5)).toFloat(); val ai = Math.toDegrees(asin(13.0 / 22.5)).toFloat()
        for (turn in floatArrayOf(0f, 180f)) {
            val outer = android.graphics.RectF(left + 12.5f * k, top + 12.5f * k, left + 87.5f * k, top + 87.5f * k)
            val inner = android.graphics.RectF(left + 27.5f * k, top + 27.5f * k, left + 72.5f * k, top + 72.5f * k)
            path.arcTo(outer, turn + ao - 45, 180 - 2 * ao, true)
            path.arcTo(inner, turn + 135 - ai, -(180 - 2 * ai), false)
            path.close()
        }
        val h = 47f / sqrt(2f); val w = 7f / sqrt(2f)
        path.moveTo(left + (50 - h - w) * k, top + (50 + h - w) * k); path.lineTo(left + (50 + h - w) * k, top + (50 - h - w) * k)
        path.lineTo(left + (50 + h + w) * k, top + (50 - h + w) * k); path.lineTo(left + (50 - h + w) * k, top + (50 + h + w) * k); path.close()
        canvas.drawPath(path, paint)
    }
    /** The dot form's dots (x, y, radius) in the 100 box. */
    private val markDots: List<Triple<Float, Float, Float>> by lazy {
        val out = ArrayList<Triple<Float, Float, Float>>(); val pitch = 3.4f; val root2 = sqrt(2f)
        for (j in 0 until 31) for (i in 0 until 31) {
            val x = pitch / 2 + i * pitch + (if (j % 2 == 1) pitch / 2 else 0f); val y = pitch / 2 + j * pitch * 0.866f
            val d = hypot(x - 50, y - 50); val across = abs((x - 50) + (y - 50)) / root2; val along = abs((x - 50) - (y - 50)) / root2
            if ((d in 25f..37f && across > 11) || (across <= 5.6f && along <= 46)) {
                val f = hypot(x - 42, y - 34) / 82
                val light = when { f < 0.22f -> 1 - f / 0.22f * 0.15f; f < 0.48f -> 0.85f - (f - 0.22f) / 0.26f * 0.5f; f < 0.66f -> 0.35f - (f - 0.48f) / 0.18f * 0.27f; else -> 0.08f }
                out.add(Triple(x, y, 1.65f * sqrt(maxOf(0.5f, light))))
            }
        }
        out
    }
}

/** The ∅ mark alone, in one color: headers and sign-in. */
class PixelMark(context: Context) : View(context) {
    var color = Palette.accent
        set(value) { field = value; invalidate() }
    private val paint = Paint()
    init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }
    override fun onDraw(canvas: Canvas) {
        val size = min(width, height).toFloat()
        Pixel.drawMark(canvas, paint, (width - size) / 2, (height - size) / 2, size, color)
    }
}

/** Daily usage as columns of square blocks; the last week is in full accent, today brightest. */
class UsageBars(context: Context) : View(context) {
    var values: List<Long> = emptyList()
        set(value) { field = value; invalidate() }
    /** How many trailing columns are lit (the chosen range); the rest are dimmed. */
    var recent = 7
        set(value) { field = value; invalidate() }
    private val density = resources.displayMetrics.density
    private val paint = Paint()
    override fun onDraw(canvas: Canvas) {
        if (values.isEmpty()) return
        val gap = 3 * density; val count = values.size
        val w = (width - gap * (count - 1)) / count
        val block = 4 * density; val pitch = 6 * density; val rows = maxOf(1, ((height + pitch - block) / pitch).toInt())
        val max = values.max().coerceAtLeast(1)
        values.forEachIndexed { i, v ->
            val lit = if (v <= 0) 1 else maxOf(1, Math.round(rows * v.toFloat() / max))
            paint.color = if (i >= count - recent) Palette.accent else Palette.past
            val left = i * (w + gap)
            for (r in 0 until lit) canvas.drawRect(left, height - r * pitch - block, left + w, height - r * pitch, paint)
        }
    }
}

/** Three signal bars: how many are lit and in which color says how good a location is. */
class SignalBars(context: Context) : View(context) {
    var level = 0
        set(value) { field = value; invalidate() }
    var color = Palette.accent
        set(value) { field = value; invalidate() }
    private val density = resources.displayMetrics.density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bar = RectF()
    override fun onDraw(canvas: Canvas) {
        val w = 3 * density; val gap = (width - 3 * w) / 2
        for (i in 0 until 3) {
            val h = height * (5 + 3.5f * i) / 12
            val left = i * (w + gap)
            bar.set(left, height - h, left + w, height.toFloat())
            paint.color = if (i < level) color else Color.rgb(68, 68, 76)
            canvas.drawRect(bar, paint)
        }
    }
}

/**
 * A node's lines (Line 1…4) as small square cells: filled when the line answered (amber when slow), an outline
 * in the danger color when it did not, a dim outline when the node does not offer it, plain while measuring.
 */
class LineCells(context: Context) : View(context) {
    companion object { const val OK = 0; const val SLOW = 1; const val DOWN = 2; const val OFF = 3; const val WAIT = 4 }
    var states: List<Int> = emptyList()
        set(value) { if (field != value) { field = value; invalidate() } }
    var cell = 6f
    var gap = 3f
    private val density = resources.displayMetrics.density
    private val paint = Paint()
    override fun onDraw(canvas: Canvas) {
        if (states.isEmpty()) return
        val size = cell * density; val step = size + gap * density; val stroke = maxOf(1f, density)
        var left = (width - (states.size * step - gap * density)) / 2f
        val top = (height - size) / 2f
        for (state in states) {
            paint.style = if (state == OK || state == SLOW || state == WAIT) Paint.Style.FILL else Paint.Style.STROKE
            paint.strokeWidth = stroke
            paint.color = when (state) { OK -> Palette.secondary; SLOW -> Palette.fair; DOWN -> Palette.danger; WAIT -> Color.rgb(66, 66, 76); else -> Color.rgb(99, 99, 107) }
            val inset = if (paint.style == Paint.Style.STROKE) stroke / 2 else 0f
            canvas.drawRect(left + inset, top + inset, left + size - inset, top + size - inset, paint)
            left += step
        }
    }
}

/** Receive and send histories share one scale, newest sample on the right. */
class RateBars(context: Context) : View(context) {
    companion object { const val COUNT = 40 }
    private var down: List<Long> = emptyList()
    private var up: List<Long> = emptyList()
    private val density = resources.displayMetrics.density
    private val line = android.graphics.Path()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = 1.5f * density
        strokeJoin = Paint.Join.ROUND
    }
    init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }
    fun set(down: List<Long>, up: List<Long>) { this.down = down; this.up = up; invalidate() }
    override fun onDraw(canvas: Canvas) {
        val peak = maxOf(1L, down.maxOrNull() ?: 0L, up.maxOrNull() ?: 0L).toFloat()
        val gap = 20f * density
        val step = (width - gap) / 2f / (COUNT - 1)
        fun drawSeries(values: List<Long>, x0: Float, ink: Int) {
            line.reset()
            values.forEachIndexed { i, value ->
                val x = x0 + (COUNT - values.size + i) * step
                val y = height - 2 * density - value / peak * (height - 4 * density)
                if (i == 0) line.moveTo(x, y) else line.lineTo(x, y)
            }
            paint.color = ink
            canvas.drawPath(line, paint)
        }
        drawSeries(down, 0f, Palette.connected)
        drawSeries(up, (width + gap) / 2f, Palette.accent)
    }
}

/** A share of the largest row as square dots: lit for the share, dim for the rest (activity ranking). */
class DotBar(context: Context, private val share: Double, private val color: Int) : View(context) {
    private val density = resources.displayMetrics.density
    private val paint = Paint()
    init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }
    override fun onDraw(canvas: Canvas) {
        val block = 4 * density; val pitch = 6 * density
        val count = maxOf(1, ((width + pitch - block) / pitch).toInt())
        val lit = if (share <= 0) 0 else maxOf(1, Math.round(count * share.coerceAtMost(1.0)).toInt())
        for (i in 0 until count) {
            paint.color = if (i < lit) color else Color.rgb(40, 40, 46)
            canvas.drawRect(i * pitch, 0f, i * pitch + block, minOf(block, height.toFloat()), paint)
        }
    }
}

/** Traffic per hour of the day, proxied (amber) under direct (dim green), in pixel blocks; the current hour is marked. */
class HourBars(context: Context) : View(context) {
    private var hours: List<Pair<Long, Long>> = emptyList()
    private var now = 0
    private val density = resources.displayMetrics.density
    private val paint = Paint()
    init { importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO }
    fun set(hours: List<Pair<Long, Long>>, now: Int) { this.hours = hours; this.now = now; invalidate() }
    override fun onDraw(canvas: Canvas) {
        val block = 3 * density; val pitch = 4 * density
        val pitchX = width.toFloat() / 24; val w = minOf(pitchX - 2 * density, 8 * density)
        val rows = maxOf(1, ((height - 4 * density + pitch - block) / pitch).toInt())
        val max = maxOf(1L, hours.maxOfOrNull { it.first + it.second } ?: 1L)
        for (i in 0 until 24) {
            val (p, d) = hours.getOrElse(i) { 0L to 0L }
            val left = i * pitchX + (pitchX - w) / 2
            val total = if (p + d <= 0) 0 else maxOf(1, Math.round(rows * (p + d).toFloat() / max))
            val proxied = if (p <= 0) 0 else maxOf(1, minOf(total, Math.round(total * p.toFloat() / (p + d))))
            val bottom = height - 4 * density
            if (total == 0) { paint.color = Color.rgb(40, 40, 46); canvas.drawRect(left, bottom - block, left + w, bottom, paint) }
            for (r in 0 until total) {
                paint.color = if (r < proxied) Palette.accent else Color.rgb(153, 153, 164)
                canvas.drawRect(left, bottom - r * pitch - block, left + w, bottom - r * pitch, paint)
            }
            if (i == now) { paint.color = Palette.secondary; canvas.drawRect(left, height - 2 * density, left + w, height.toFloat(), paint) }
        }
    }
}

/**
 * Traffic per day for the usage page: one rounded bar per day, the chosen day lit in the accent and the others dim.
 * A tap (or drag) picks the day under the finger; [onPick] gets its index.
 */
class DayBars(context: Context, private val onPick: (Int) -> Unit) : View(context) {
    private var values: List<Long> = emptyList()
    private var picked = -1
    private val density = resources.displayMetrics.density
    private val paint = Paint().apply { isAntiAlias = true }
    private val box = RectF()
    fun set(values: List<Long>, picked: Int) { this.values = values; this.picked = picked; invalidate() }
    override fun onTouchEvent(event: android.view.MotionEvent): Boolean {
        if (values.isEmpty()) return false
        if (event.action == android.view.MotionEvent.ACTION_DOWN) parent?.requestDisallowInterceptTouchEvent(true)
        if (event.action in listOf(android.view.MotionEvent.ACTION_DOWN, android.view.MotionEvent.ACTION_MOVE, android.view.MotionEvent.ACTION_UP)) {
            val index = (event.x / width * values.size).toInt().coerceIn(0, values.size - 1)
            if (index != picked) { picked = index; invalidate(); onPick(index) }
        }
        return true
    }
    override fun onDraw(canvas: Canvas) {
        if (values.isEmpty()) return
        val pitch = width.toFloat() / values.size
        val gap = minOf(3 * density, pitch * 0.35f)
        val radius = minOf(2 * density, (pitch - gap) / 2)
        val max = maxOf(1L, values.max())
        for ((i, value) in values.withIndex()) {
            val h = if (value <= 0) 3 * density else maxOf(3 * density, height * value.toFloat() / max)
            box.set(i * pitch + gap / 2, height - h, (i + 1) * pitch - gap / 2, height.toFloat())
            paint.color = when { i == picked -> Palette.accent; value <= 0 -> Palette.raised; else -> Palette.past }
            canvas.drawRoundRect(box, radius, radius, paint)
        }
    }
}

/** Decorative only. Stop scheduling frames when hidden or animations are disabled. */
class LocationWave(context: Context) : View(context) {
    private val ink = Paint().apply { color = Palette.accent }
    override fun onDraw(canvas: Canvas) {
        val moving = ValueAnimator.areAnimatorsEnabled() && isShown && windowVisibility == VISIBLE
        val t = if (moving) android.os.SystemClock.uptimeMillis() / 3400.0 else 0.0
        val side = resources.displayMetrics.density * 1.35f
        for (j in 0 until 17) {
            val f = j / 17.0
            val amplitude = 0.48 + 0.17 * kotlin.math.cos(t + 4 * f)
            for (i in 0 until 56) {
                val x = i / 56.0
                val u = (x - 0.65 + f * 0.25) * 4
                val y = 0.65 + f * 0.5 - kotlin.math.exp(-u * u) * amplitude + 0.09 * kotlin.math.sin(7 * x + t + 5 * f)
                ink.alpha = ((210 - 145 * f) * x).toInt()
                val left = (width * x).toFloat()
                val top = (height * y).toFloat()
                canvas.drawRect(left, top, left + side, top + side, ink)
            }
        }
        if (moving) postInvalidateDelayed(80)
    }
}
