package com.saral.downloadmanager

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.TypefaceSpan
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.content.res.ResourcesCompat
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import java.util.Locale

/** Renders the job list as desktop-style cards (pack tile, status pill, segment bar, rich meta). */
class DownloadAdapter(
    private val onClick: (DownloadJob) -> Unit,
    private val onToggle: (DownloadJob) -> Unit,
    private val onRemove: (DownloadJob) -> Unit,
) : RecyclerView.Adapter<DownloadAdapter.Holder>() {

    private var items: List<DownloadJob> = emptyList()

    // Diffing rebinds only the rows that changed, so progress ticks don't disturb scroll or touch state.
    fun submit(list: List<DownloadJob>) {
        val old = items
        if (old === list) return
        items = list
        DiffUtil.calculateDiff(object : DiffUtil.Callback() {
            override fun getOldListSize() = old.size
            override fun getNewListSize() = list.size
            override fun areItemsTheSame(o: Int, n: Int) = old[o].id == list[n].id
            override fun areContentsTheSame(o: Int, n: Int) = old[o] == list[n]
        }).dispatchUpdatesTo(this)
    }

    override fun getItemCount(): Int = items.size

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder =
        Holder(LayoutInflater.from(parent.context).inflate(R.layout.item_download, parent, false))

    override fun onBindViewHolder(holder: Holder, position: Int) = holder.bind(items[position])

    inner class Holder(v: View) : RecyclerView.ViewHolder(v) {
        private val card = v as MaterialCardView
        private val badge = v.findViewById<ImageView>(R.id.badge)
        private val name = v.findViewById<TextView>(R.id.name)
        private val pill = v.findViewById<View>(R.id.status_pill)
        private val dot = v.findViewById<View>(R.id.status_dot)
        private val statusText = v.findViewById<TextView>(R.id.status_text)
        private val progress = v.findViewById<SegmentedProgressView>(R.id.progress)
        private val meta = v.findViewById<TextView>(R.id.meta)
        private val action = v.findViewById<MaterialButton>(R.id.action)
        private val remove = v.findViewById<MaterialButton>(R.id.remove)
        private var bound: DownloadJob? = null

        init {
            action.setOnClickListener { bound?.let(onToggle) }
            remove.setOnClickListener { bound?.let(onRemove) }
        }

        fun bind(job: DownloadJob) {
            bound = job
            val ctx = itemView.context
            name.text = job.name

            val pack = if (job.kind == JobKind.TORRENT) TORRENT else packFor(job.name, job.mime)
            badge.setImageResource(pack.glyph)
            badge.backgroundTintList = ColorStateList.valueOf(color(ctx, pack.tile))

            val (pillBg, pillFg) = when (job.status) {
                Status.DOWNLOADING -> R.color.brand_subtle to R.color.brand_text
                Status.QUEUED, Status.PAUSED -> R.color.neutral_bg to R.color.neutral_ink
                Status.DONE -> R.color.ok_bg to R.color.ok_ink
                Status.FAILED -> R.color.err_bg to R.color.err_ink
            }
            pill.backgroundTintList = ColorStateList.valueOf(color(ctx, pillBg))
            dot.backgroundTintList = ColorStateList.valueOf(color(ctx, pillFg))
            statusText.setTextColor(color(ctx, pillFg))
            statusText.setText(
                when (job.status) {
                    Status.DOWNLOADING -> R.string.pill_downloading
                    Status.QUEUED -> R.string.pill_queued
                    Status.PAUSED -> R.string.pill_paused
                    Status.DONE -> R.string.pill_done
                    Status.FAILED -> R.string.pill_failed
                }
            )

            val showProgress = job.isActive || job.status == Status.DONE || job.total > 0 || job.done > 0
            progress.visibility = if (showProgress) View.VISIBLE else View.GONE
            if (showProgress) progress.bind(job)

            if (job.status == Status.FAILED) {
                meta.text = job.error ?: ctx.getString(R.string.status_failed)
                meta.setTextColor(color(ctx, R.color.err_ink))
            } else {
                meta.setTextColor(color(ctx, R.color.ink_3))
                meta.text = metaFor(ctx, job)
            }

            when (job.status) {
                Status.DOWNLOADING, Status.QUEUED -> {
                    action.visibility = View.VISIBLE
                    action.setIconResource(R.drawable.ic_pause)
                    action.contentDescription = ctx.getString(R.string.cd_pause, job.name)
                }
                Status.PAUSED -> {
                    action.visibility = View.VISIBLE
                    action.setIconResource(R.drawable.ic_play)
                    action.contentDescription = ctx.getString(R.string.cd_resume, job.name)
                }
                Status.FAILED -> {
                    action.visibility = View.VISIBLE
                    action.setIconResource(R.drawable.ic_retry)
                    action.contentDescription = ctx.getString(R.string.cd_retry, job.name)
                }
                Status.DONE -> action.visibility = View.GONE
            }
            action.tooltipText = action.contentDescription
            remove.contentDescription = ctx.getString(if (job.status == Status.DONE) R.string.cd_forget else R.string.cd_remove, job.name)
            remove.tooltipText = remove.contentDescription

            val done = job.status == Status.DONE
            card.isClickable = done
            card.isFocusable = done
            card.setOnClickListener(if (done) View.OnClickListener { onClick(job) } else null)
        }

        private fun color(ctx: Context, res: Int): Int = ContextCompat.getColor(ctx, res)
    }

    /** Desktop `.job-meta`: light items separated by dots, with strong items in ink-1 semibold. */
    private fun metaFor(ctx: Context, job: DownloadJob): CharSequence {
        val sb = SpannableStringBuilder()
        val strongFont = ResourcesCompat.getFont(ctx, R.font.inter_bold) ?: Typeface.DEFAULT_BOLD
        fun item(text: String, strong: Boolean = false) {
            if (text.isEmpty()) return
            // The dot sticks to the next item, so a wrapped line starts with "·" instead of ending on one.
            if (sb.isNotEmpty()) sb.append(" ·\u00A0")
            val start = sb.length
            // Keep number + unit together ("24.0 MB", "0:19 left") so lines only break between items.
            sb.append(text.replace(UNIT_SPACE, "\u00A0"))
            if (strong) {
                sb.setSpan(ForegroundColorSpan(ContextCompat.getColor(ctx, R.color.ink_1)), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                sb.setSpan(TypefaceSpan(strongFont), start, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }
        val total = job.total
        val torrent = job.kind == JobKind.TORRENT
        fun peers() {
            if (job.peers > 0) item(ctx.resources.getQuantityString(R.plurals.meta_peers, job.peers, job.peers))
        }
        when (job.status) {
            Status.QUEUED -> {
                item(ctx.getString(R.string.status_waiting))
                if (total > 0) item(Format.bytes(total))
            }
            Status.DOWNLOADING -> if (total > 0) {
                item(ctx.getString(R.string.meta_of, Format.bytes(job.done), Format.bytes(total)))
                item("${job.percent}%", strong = true)
                val speed = Format.speed(job.speed)
                if (speed.isEmpty()) item(ctx.getString(R.string.status_starting)) else item(speed, strong = true)
                Format.eta(total - job.done, job.speed).takeIf { it.isNotEmpty() }?.let { item(ctx.getString(R.string.eta_left, it)) }
                if (torrent) peers() else if (job.segments.size > 1) item(ctx.getString(R.string.meta_connections, job.segments.size))
            } else if (torrent) {
                item(ctx.getString(R.string.status_finding_peers))
                peers()
            } else {
                item(ctx.getString(R.string.status_downloaded, Format.bytes(job.done)))
                val speed = Format.speed(job.speed)
                if (speed.isEmpty()) item(ctx.getString(R.string.status_starting)) else item(speed, strong = true)
            }
            Status.PAUSED -> {
                if (total > 0) {
                    item(ctx.getString(R.string.meta_of, Format.bytes(job.done), Format.bytes(total)))
                    item("${job.percent}%", strong = true)
                } else {
                    item(ctx.getString(R.string.status_downloaded, Format.bytes(job.done)))
                }
                item(ctx.getString(R.string.pill_paused))
                if (torrent) peers()
            }
            Status.DONE -> {
                item(Format.bytes(total.coerceAtLeast(job.done)), strong = true)
                item(ctx.getString(R.string.saved_to))
            }
            Status.FAILED -> Unit // error text is shown instead of meta
        }
        return sb
    }

    private data class Pack(val tile: Int, val glyph: Int)

    companion object {
        private val UNIT_SPACE = Regex("(?<=[\\d%])\\s+(?=[A-Za-z/])")
        private val DOCS = Pack(R.color.pack_docs, R.drawable.ic_pack_docs)
        private val VIDEO = Pack(R.color.pack_video, R.drawable.ic_pack_video)
        private val AUDIO = Pack(R.color.pack_audio, R.drawable.ic_pack_audio)
        private val IMAGES = Pack(R.color.pack_images, R.drawable.ic_pack_images)
        private val ARCHIVES = Pack(R.color.pack_archives, R.drawable.ic_pack_archives)
        private val TORRENT = Pack(R.color.pack_torrents, R.drawable.ic_pack_torrents)
        private val APPS = Pack(R.color.pack_apps, R.drawable.ic_pack_installers)

        private val EXT_VIDEO = setOf("mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "mpg", "mpeg", "mts", "m2ts", "3gp", "ogv")
        private val EXT_AUDIO = setOf("mp3", "flac", "wav", "ogg", "m4a", "aac", "opus", "wma", "aiff", "alac", "mid", "midi")
        private val EXT_IMAGE = setOf("jpg", "jpeg", "png", "gif", "bmp", "webp", "svg", "tif", "tiff", "heic", "ico", "avif", "psd", "raw")
        private val EXT_ARCHIVE = setOf("zip", "rar", "7z", "tar", "gz", "bz2", "xz", "tgz", "zst", "cab")
        private val EXT_APP = setOf("exe", "msi", "apk", "deb", "rpm", "appimage", "pkg", "jar", "msix", "appx", "iso", "img", "dmg", "vhd", "vhdx", "vmdk", "cue", "nrg", "mdf")

        /** Same kind -> pack mapping as the desktop job tiles; unknown files fall back to documents. */
        private fun packFor(name: String, mime: String?): Pack {
            val ext = name.substringAfterLast('.', "").lowercase(Locale.US)
            return when {
                ext in EXT_VIDEO -> VIDEO
                ext in EXT_AUDIO -> AUDIO
                ext in EXT_IMAGE -> IMAGES
                ext in EXT_ARCHIVE -> ARCHIVES
                ext in EXT_APP -> APPS
                mime == null -> DOCS
                mime.startsWith("video/") -> VIDEO
                mime.startsWith("audio/") -> AUDIO
                mime.startsWith("image/") -> IMAGES
                else -> DOCS
            }
        }
    }
}
