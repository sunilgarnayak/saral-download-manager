package com.saral.downloadmanager

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.util.AttributeSet
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.view.animation.LinearInterpolator
import androidx.core.content.ContextCompat

/**
 * Desktop `.chunks`: one rounded bar per HTTP segment, sized by segment length, so each connection
 * fills its own share side by side. A downloading bar carries the moving azure highlight (barFlow);
 * the system animator scale turns it off for reduced motion.
 */
class SegmentedProgressView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : View(context, attrs) {

    private val gap = 4f * resources.displayMetrics.density
    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = color(R.color.track) }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rect = RectF()
    private val matrix = Matrix()

    private val accentFrom = color(R.color.accent_from)
    private val accentTo = color(R.color.accent_to)
    private val highlight = blend(accentTo, Color.WHITE, 0.45f)
    private val doneColor = color(R.color.ok_fill)
    private val idleColor = color(R.color.progress_idle)
    private val errorColor = color(R.color.err_fill)

    // (weight, fill fraction) per chunk; a single chunk means a single-stream download.
    private var chunks: List<Pair<Float, Float>> = listOf(1f to 0f)
    private var status: Status = Status.QUEUED
    private var percent = 0
    private var phase = 0f
    private var flow: ValueAnimator? = null
    private var flowShader: LinearGradient? = null

    init {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    }

    fun bind(job: DownloadJob) {
        status = job.status
        percent = job.percent
        val segs = job.segments
        chunks = when {
            segs.size > 1 -> segs.map { s ->
                val fraction = if (job.status == Status.DONE) 1f else (s.done.toFloat() / s.length).coerceIn(0f, 1f)
                s.length.toFloat() to fraction
            }
            job.status == Status.DONE -> listOf(1f to 1f)
            else -> listOf(1f to if (job.total > 0) (job.done.toFloat() / job.total).coerceIn(0f, 1f) else 0f)
        }
        contentDescription = context.getString(R.string.cd_progress, job.name, percent)
        if (status == Status.DOWNLOADING && ValueAnimator.areAnimatorsEnabled()) startFlow() else stopFlow()
        invalidate()
    }

    private fun startFlow() {
        if (flow != null) return
        flow = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 2400L
            interpolator = LinearInterpolator()
            repeatCount = ValueAnimator.INFINITE
            addUpdateListener {
                phase = it.animatedValue as Float
                invalidate()
            }
            start()
        }
    }

    private fun stopFlow() {
        flow?.cancel()
        flow = null
        phase = 0f
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (status == Status.DOWNLOADING && ValueAnimator.areAnimatorsEnabled()) startFlow()
    }

    override fun onDetachedFromWindow() {
        super.onDetachedFromWindow()
        flow?.cancel()
        flow = null
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        flowShader = null
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) return
        when (status) {
            Status.DOWNLOADING -> if (ValueAnimator.areAnimatorsEnabled()) {
                val shader = flowShader ?: LinearGradient(
                    0f, 0f, w, 0f,
                    intArrayOf(accentFrom, accentTo, highlight, accentTo, accentFrom),
                    floatArrayOf(0f, 0.28f, 0.5f, 0.72f, 1f),
                    Shader.TileMode.REPEAT,
                ).also { flowShader = it }
                matrix.setTranslate(-phase * w, 0f)
                shader.setLocalMatrix(matrix)
                fillPaint.shader = shader
            } else {
                // Static gradient when animations are off (desktop prefers-reduced-motion).
                fillPaint.shader = LinearGradient(0f, 0f, w, 0f, accentFrom, accentTo, Shader.TileMode.CLAMP)
            }
            Status.DONE -> fillPaint.setShaderColor(doneColor)
            Status.PAUSED, Status.QUEUED -> fillPaint.setShaderColor(idleColor)
            Status.FAILED -> fillPaint.setShaderColor(errorColor)
        }
        val radius = h / 2f
        val usable = w - gap * (chunks.size - 1)
        val totalWeight = chunks.sumOf { it.first.toDouble() }.toFloat().coerceAtLeast(0.0001f)
        var x = 0f
        for ((weight, fraction) in chunks) {
            val cw = usable * weight / totalWeight
            rect.set(x, 0f, x + cw, h)
            canvas.drawRoundRect(rect, radius, radius, trackPaint)
            if (fraction > 0f) {
                rect.set(x, 0f, x + cw * fraction, h)
                canvas.drawRoundRect(rect, radius, radius, fillPaint)
            }
            x += cw + gap
        }
    }

    override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
        super.onInitializeAccessibilityNodeInfo(info)
        info.className = android.widget.ProgressBar::class.java.name
        if (percent >= 0) {
            info.rangeInfo = AccessibilityNodeInfo.RangeInfo.obtain(
                AccessibilityNodeInfo.RangeInfo.RANGE_TYPE_PERCENT, 0f, 100f, percent.toFloat(),
            )
        }
    }

    private fun Paint.setShaderColor(c: Int) {
        shader = null
        color = c
    }

    private fun color(res: Int): Int = ContextCompat.getColor(context, res)

    private fun blend(a: Int, b: Int, t: Float): Int = Color.rgb(
        (Color.red(a) + (Color.red(b) - Color.red(a)) * t).toInt(),
        (Color.green(a) + (Color.green(b) - Color.green(a)) * t).toInt(),
        (Color.blue(a) + (Color.blue(b) - Color.blue(a)) * t).toInt(),
    )
}
