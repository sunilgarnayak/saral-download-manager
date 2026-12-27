package com.saral.downloadmanager

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.recyclerview.widget.ConcatAdapter
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.floatingactionbutton.ExtendedFloatingActionButton
import com.google.android.material.progressindicator.LinearProgressIndicator
import kotlinx.coroutines.launch

/**
 * Single screen, same composition as the desktop app: brand, hero, overview stats, composer, then
 * the job list. Compact/medium widths scroll everything in one column (header and footer are list
 * items); expanded widths (`layout-w840dp`) dock the compose panel beside the list. A shared link
 * prefills the composer instead of opening a dialog.
 */
class MainActivity : AppCompatActivity() {
    private lateinit var list: RecyclerView
    private lateinit var jobAdapter: DownloadAdapter
    private var header: HeaderAdapter? = null
    private var overviewHost: View? = null
    private var input: EditText? = null
    private var errorView: TextView? = null
    private var fab: ExtendedFloatingActionButton? = null
    private var composerCard: View? = null
    private var fabShown = false
    private val fabLoc = IntArray(2)
    private val listLoc = IntArray(2)
    private var pendingUrl: String? = null
    private var lastSubmit = 0L
    private var clipboardPending = false
    private var jobs: List<DownloadJob> = emptyList()
    private val engine get() = (application as SaralApp).engine

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContentView(R.layout.activity_main)

        val root = findViewById<View>(R.id.root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        applyReadableWidth(root, findViewById(R.id.column))

        list = findViewById(R.id.list)
        jobAdapter = DownloadAdapter(
            onClick = { job -> if (job.status == Status.DONE) openFile(job) },
            onToggle = { job ->
                when (job.status) {
                    Status.DOWNLOADING, Status.QUEUED -> engine.pause(job.id)
                    Status.PAUSED, Status.FAILED -> {
                        requestNotificationPermission()
                        engine.start(job.id)
                    }
                    Status.DONE -> Unit
                }
            },
            onRemove = { job -> engine.remove(job.id) },
        )
        val footer = FooterAdapter()
        // Expanded layout has the compose panel in XML; compact/medium get the header as list item 0.
        if (findViewById<View?>(R.id.add_panel) != null) {
            overviewHost = root
            wireComposer(root)
        } else {
            header = HeaderAdapter()
        }
        val listHeader = header
        list.layoutManager = LinearLayoutManager(this)
        // The expanded layout already has the footer in XML under the list.
        list.adapter = if (listHeader != null) ConcatAdapter(listHeader, jobAdapter, footer) else jobAdapter
        list.itemAnimator = null
        fab = findViewById<View?>(R.id.fab) as? ExtendedFloatingActionButton
        fab?.setOnClickListener { focusComposer() }
        // Desktop shows the floating add button only once the composer has scrolled out of view.
        list.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> updateFab() }
        if (fab != null) {
            list.addOnScrollListener(object : RecyclerView.OnScrollListener() {
                override fun onScrolled(rv: RecyclerView, dx: Int, dy: Int) = updateFab()
            })
        }

        clipboardPending = savedInstanceState == null
        // Compact layout builds the composer later (list header), so read the share intent now;
        // wireComposer() applies the pending URL once the input exists.
        if (savedInstanceState == null) handleIntent(intent)
        if (input != null) applyClipboard()

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                engine.jobs.collect { updated ->
                    jobs = updated
                    jobAdapter.submit(updated)
                    (overviewHost ?: header?.view)?.let { bindOverview(it, updated) }
                    updateFab()
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    /** Keeps the column readable on wide windows: gutter on phones, centred and capped on tablets. */
    private fun applyReadableWidth(root: View, column: View) {
        val maxWidth = resources.getDimensionPixelSize(R.dimen.content_max_width)
        val gutter = resources.getDimensionPixelSize(R.dimen.gutter)
        root.addOnLayoutChangeListener { v, l, _, r, _, _, _, _, _ ->
            val available = (r - l) - v.paddingLeft - v.paddingRight
            val pad = maxOf(gutter, (available - maxWidth) / 2)
            if (column.paddingStart != pad || column.paddingEnd != pad) {
                column.setPadding(pad, column.paddingTop, pad, column.paddingBottom)
            }
        }
    }

    /** Wires the composer card wherever it lives (list header on compact, panel on expanded). */
    private fun wireComposer(host: View) {
        val edit = host.findViewById<EditText?>(R.id.url_input) ?: return
        val paste = host.findViewById<View>(R.id.paste_button)
        val add = host.findViewById<View>(R.id.add_button)
        val error = host.findViewById<TextView>(R.id.form_error)
        input = edit
        errorView = error
        composerCard = host.findViewById(R.id.composer_card)
        edit.doAfterTextChanged { error.visibility = View.GONE }
        edit.setOnEditorActionListener { _, actionId, _ ->
            if (actionId != EditorInfo.IME_ACTION_GO) return@setOnEditorActionListener false
            // Hardware Enter can report the action twice (down + up); submit once per press.
            val now = SystemClock.uptimeMillis()
            if (now - lastSubmit > 350) {
                lastSubmit = now
                add.performClick()
            }
            true
        }
        paste.setOnClickListener {
            val url = clipboardUrl()
            if (url == null) {
                Toast.makeText(this, R.string.clipboard_empty, Toast.LENGTH_SHORT).show()
            } else {
                edit.setText(url)
                edit.setSelection(url.length)
            }
        }
        add.setOnClickListener {
            val link = Format.normalizeLink(edit.text?.toString().orEmpty())
            val isMagnet = link != null && link.startsWith("magnet:", ignoreCase = true)
            if (link == null || (isMagnet && !addMagnet(link))) {
                error.setText(R.string.error_invalid_url)
                error.visibility = View.VISIBLE
                return@setOnClickListener
            }
            if (!isMagnet) {
                requestNotificationPermission()
                engine.add(link)
            }
            edit.setText("")
        }
        host.findViewById<View?>(R.id.empty_cta)?.setOnClickListener { focusComposer() }
        applyPending()
        applyClipboard()
    }

    /** Overview cards + list heading, bound from the same job list that feeds the rows. */
    private fun bindOverview(host: View, jobs: List<DownloadJob>) {
        val active = jobs.count { it.isActive }
        val done = jobs.count { it.status == Status.DONE }
        val total = jobs.size
        host.findViewById<TextView?>(R.id.stat_active)?.text = active.toString()
        host.findViewById<TextView?>(R.id.stat_active_sub)?.text =
            if (active > 0) getString(R.string.stat_active_running, active) else getString(R.string.stat_active_idle)
        host.findViewById<TextView?>(R.id.stat_done)?.text = done.toString()
        host.findViewById<TextView?>(R.id.stat_done_sub)?.text =
            if (total > 0) getString(R.string.stat_done_of, done, total) else getString(R.string.stat_done_none)
        host.findViewById<LinearProgressIndicator?>(R.id.stat_done_bar)?.apply {
            visibility = if (total > 0) View.VISIBLE else View.GONE
            progress = if (total > 0) done * 100 / total else 0
        }
        val received = jobs.sumOf { j -> if (j.total > 0) j.done.coerceAtMost(j.total) else j.done.coerceAtLeast(0L) }
        host.findViewById<TextView?>(R.id.stat_total)?.text = Format.bytes(received)
        host.findViewById<TextView?>(R.id.stat_total_sub)?.text =
            if (total > 0) getString(R.string.stat_received_across, total) else getString(R.string.stat_received_none)
        host.findViewById<TextView?>(R.id.count_chip)?.text = total.toString()
        host.findViewById<View?>(R.id.empty)?.visibility = if (total == 0) View.VISIBLE else View.GONE
    }

    private fun handleIntent(intent: Intent?) {
        val magnet = intent?.takeIf { it.action == Intent.ACTION_VIEW }?.dataString
            ?.takeIf { it.startsWith("magnet:", ignoreCase = true) }
        if (magnet != null) {
            if (!addMagnet(magnet)) Toast.makeText(this, R.string.magnet_failed, Toast.LENGTH_SHORT).show()
        } else if (intent?.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            pendingUrl = Format.extractUrl(intent.getStringExtra(Intent.EXTRA_TEXT)) ?: return
            applyPending()
        }
    }

    /** Adds a magnet job and says what happened; false when the link was rejected. */
    private fun addMagnet(magnet: String): Boolean {
        val id = engine.addMagnet(magnet) ?: return false
        errorView?.visibility = View.GONE
        requestNotificationPermission()
        val msg = if (engine.find(id)?.status == Status.DONE) R.string.magnet_exists else R.string.magnet_added
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
        return true
    }

    private fun applyPending() {
        val url = pendingUrl ?: return
        val edit = input ?: return
        pendingUrl = null
        setComposerText(edit, url, focus = true)
    }

    private fun applyClipboard() {
        if (!clipboardPending) return
        val edit = input ?: return
        clipboardPending = false
        if (edit.text.isNullOrEmpty()) clipboardUrl()?.let { setComposerText(edit, it, focus = false) }
    }

    private fun setComposerText(edit: EditText, url: String, focus: Boolean) {
        edit.setText(url)
        edit.setSelection(0)
        if (focus) focusComposer(selectStart = true)
    }

    private fun focusComposer(selectStart: Boolean = false) {
        val edit = input ?: return
        edit.requestFocus()
        // Gaining focus moves the caret to the end of a prefilled URL; keep the start of the link in view.
        if (selectStart) edit.setSelection(0)
        // Next frame: the header may be created during the current layout pass (card.top is not final yet).
        list.post {
            revealComposer()
            showIme(edit)
        }
        // The IME shrinks the list only after the first scroll, which may have hit the old bottom; re-anchor then.
        val settle = object : View.OnLayoutChangeListener {
            override fun onLayoutChange(v: View, l: Int, t: Int, r: Int, b: Int, ol: Int, ot: Int, or: Int, ob: Int) {
                if (b < ob) {
                    list.removeOnLayoutChangeListener(this)
                    list.post { revealComposer() }
                }
            }
        }
        list.addOnLayoutChangeListener(settle)
    }

    /** Compact layout: scroll the composer card (inside list item 0) to the top so the keyboard can't cover it. */
    private fun revealComposer() {
        val card = composerCard ?: return
        val item = card.parent as? View ?: return
        val dy = card.top + item.top - list.paddingTop
        if (dy > 0) list.scrollBy(0, dy)
    }

    /** Compact layout only: the FAB appears once the composer card has scrolled off the top of the list. */
    private fun updateFab() {
        val button = fab ?: return
        val card = composerCard ?: return
        val head = header?.view ?: return
        // computeVerticalScrollOffset is only an estimate for variable-height rows; compare real positions instead.
        // The header is position 0, so a detached header means it has been scrolled off the top.
        val show = if (!head.isAttachedToWindow) true else {
            card.getLocationInWindow(fabLoc)
            list.getLocationInWindow(listLoc)
            fabLoc[1] + card.height <= listLoc[1] + list.paddingTop
        }
        if (show == fabShown) return
        fabShown = show
        if (show) button.show() else button.hide()
    }

    private fun showIme(edit: EditText) {
        (getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)?.showSoftInput(edit, InputMethodManager.SHOW_IMPLICIT)
    }

    private fun clipboardUrl(): String? {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return null
        val text = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
        return Format.extractUrl(text)
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun openFile(job: DownloadJob) {
        val uri = job.uri?.let(Uri::parse) ?: return
        val mime = contentResolver.getType(uri) ?: job.mime ?: "*/*"
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.open_failed, Toast.LENGTH_SHORT).show()
        }
    }

    /** Compact/medium: brand, hero, overview, composer, list heading and empty card scroll with the list. */
    private inner class HeaderAdapter : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        var view: View? = null
            private set

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            val v = LayoutInflater.from(parent.context).inflate(R.layout.view_header_compact, parent, false)
            view = v
            wireComposer(v)
            return object : RecyclerView.ViewHolder(v) {}
        }

        override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
            view = holder.itemView
            bindOverview(holder.itemView, jobs)
        }

        override fun getItemCount(): Int = 1
    }

    private class FooterAdapter : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            val v = LayoutInflater.from(parent.context).inflate(R.layout.view_footer, parent, false)
            return object : RecyclerView.ViewHolder(v) {}
        }

        override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) = Unit

        override fun getItemCount(): Int = 1
    }
}
