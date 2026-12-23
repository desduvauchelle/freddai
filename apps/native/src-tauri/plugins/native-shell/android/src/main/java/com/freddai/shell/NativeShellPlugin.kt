package com.freddai.shell

import android.app.Activity
import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.view.Gravity
import android.view.WindowManager
import android.webkit.WebView
import android.widget.*
import android.text.Editable
import android.text.TextWatcher
import android.text.InputType
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AlertDialog
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.drawerlayout.widget.DrawerLayout
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.JSObject
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

@TauriPlugin
class NativeShellPlugin(private var host: Activity) : Plugin(host) {
    private lateinit var dashboard: DashboardView
    private lateinit var contentWebView: WebView
    private lateinit var contentRoot: LinearLayout
    private var dashboardModel = JSONObject()
    private var voiceEnabled = false
    private var voiceBusy = false
    private var composerRecorder: ComposerRecorder? = null
    private var sendButton: View? = null
    /** True once transcription filled the draft; cleared when the field empties or the draft is sent. */
    private var voiceOrigin = false
    private val lastStatus = HashMap<String, String>()
    private var statusBefore = HashMap<String, String>()
    private lateinit var voiceStatus: RecordingStatusView
    private lateinit var mainPanel: LinearLayout
    private lateinit var drawerSurface: FrameLayout
    private lateinit var sidebarView: LinearLayout
    private var persistentSidebar = false
    private var cameraPicker: androidx.activity.result.ActivityResultLauncher<android.net.Uri>? = null
    private var cameraFile: File? = null
    private lateinit var drawer: DrawerLayout
    private lateinit var navigation: LinearLayout
    private lateinit var composer: LinearLayout
    private lateinit var modelButton: Button
    private lateinit var agentButton: Button
    private lateinit var accessButton: ImageButton
    private lateinit var editor: EditText
    private lateinit var subtitle: TextView
    private lateinit var title: TextView
    private lateinit var connection: Button
    private lateinit var list: LinearLayout
    private lateinit var viewFilter: Button
    private lateinit var dashboardTile: Button
    private lateinit var commanderTile: Button
    private lateinit var filterChips: LinearLayout
    private lateinit var filterChipsScroll: HorizontalScrollView
    private lateinit var chips: LinearLayout
    private val collapsedProjects = mutableSetOf<String>()
    private var model = JSONObject()
    private var meta = JSONObject()
    private var threadSheet: com.google.android.material.bottomsheet.BottomSheetDialog? = null
    private var sheetParent: ViewGroup? = null
    private var sheetIndex = 0
    private var sheetParams: ViewGroup.LayoutParams? = null
    private var sheetBackdrop: View? = null
    private var sheetHandle: View? = null
    private var sheetDestinationReady = false
    private var backNav = false
    private var sheetNavigation = false
    private lateinit var menuButton: Button

    private fun openThreadSheet() {
        if (threadSheet != null) return
        val parent = drawer.parent as? ViewGroup ?: return
        sheetDestinationReady = false
        sheetBackdrop?.let { stale -> (stale.parent as? ViewGroup)?.removeView(stale); sheetBackdrop = null }
        sheetParent = parent; sheetIndex = parent.indexOfChild(drawer); sheetParams = drawer.layoutParams
        val bitmap = android.graphics.Bitmap.createBitmap(drawer.width.coerceAtLeast(1), drawer.height.coerceAtLeast(1), android.graphics.Bitmap.Config.ARGB_8888)
        drawer.draw(android.graphics.Canvas(bitmap))
        val backdrop = ImageView(host).apply { setImageBitmap(bitmap); scaleType = ImageView.ScaleType.FIT_XY }
        parent.addView(backdrop, sheetIndex, sheetParams); sheetBackdrop = backdrop
        parent.removeView(drawer)
        // System back never dismisses the sheet natively: JS decides (list <-> conversation <-> close) and drives the next set_mode.
        val dialog = object : com.google.android.material.bottomsheet.BottomSheetDialog(host) {
            @Deprecated("Routed to JS") override fun onBackPressed() { event("navBack") }
        }
        dialog.onBackPressedDispatcher.addCallback(object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { event("navBack") }
        })
        threadSheet = dialog
        dialog.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        dialog.setContentView(drawer)
        dialog.behavior.apply {
            skipCollapsed = true
            isFitToContents = false
            expandedOffset = (parent.height * 0.1f).toInt()
            state = com.google.android.material.bottomsheet.BottomSheetBehavior.STATE_EXPANDED
            // Dragged past the midpoint: settle closed. HIDDEN makes BottomSheetDialog call cancel(), which marks cancelledByUser.
            addBottomSheetCallback(object : com.google.android.material.bottomsheet.BottomSheetBehavior.BottomSheetCallback() {
                override fun onStateChanged(sheet: View, newState: Int) {
                    if (newState == com.google.android.material.bottomsheet.BottomSheetBehavior.STATE_HALF_EXPANDED) state = com.google.android.material.bottomsheet.BottomSheetBehavior.STATE_HIDDEN
                }
                override fun onSlide(sheet: View, slideOffset: Float) {}
            })
        }
        var cancelledByUser = false
        dialog.setOnCancelListener { cancelledByUser = true }
        dialog.setOnDismissListener {
            (drawer.parent as? ViewGroup)?.removeView(drawer)
            parent.addView(drawer, sheetIndex.coerceAtMost(parent.childCount), sheetParams)
            sheetBackdrop?.bringToFront()
            threadSheet = null; sheetParent = null
            sheetHandle?.visibility = View.GONE; ViewCompat.requestApplyInsets(drawer)
            if (cancelledByUser) event("navBack")
            revealSheetDestination()
            // Safety net: a backdrop left over the app swallows every touch, so never wait forever for the web layer's answer.
            sheetBackdrop?.let { pending ->
                pending.postDelayed({
                    if (threadSheet == null && sheetBackdrop === pending) {
                        android.util.Log.w("FreddaiNav", "backdrop.forceRemoved after restore timeout — web layer never confirmed navBack")
                        (pending.parent as? ViewGroup)?.removeView(pending)
                        sheetBackdrop = null
                    }
                }, 800)
            }
        }
        sheetHandle?.visibility = View.VISIBLE; ViewCompat.requestApplyInsets(drawer)
        dialog.show()
        dialog.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)?.layoutParams?.height = ViewGroup.LayoutParams.MATCH_PARENT
    }

    private fun revealSheetDestination() {
        if (threadSheet != null || !sheetDestinationReady) return
        val backdrop = sheetBackdrop ?: return
        contentWebView.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                if (threadSheet == null && sheetBackdrop === backdrop) {
                    (backdrop.parent as? ViewGroup)?.removeView(backdrop)
                    sheetBackdrop = null
                }
            }
        })
    }

    private var mode = "other"
    // Active Commander call, pushed by JS in set_mode. The header shows a compact group instead of the phone button.
    private var callActive = false
    private var callStartedAt: Long? = null
    private var callMuted = false
    private var callPhase = "idle"
    private var callGroup: LinearLayout? = null
    private lateinit var callWave: TextView
    private lateinit var callTime: TextView
    private lateinit var callMute: Button
    private var callWaveAnimator: android.animation.ObjectAnimator? = null
    private val callTick = object : Runnable {
        override fun run() {
            if (!callActive || callGroup?.isAttachedToWindow != true) return
            refreshCallTime(); callTime.postDelayed(this, 1000)
        }
    }
    @Volatile private var installed = false
    private var installAttempts = 0
    private val files = mutableListOf<JSONObject>()
    private val attachments get() = File(host.cacheDir, "freddai-attachments").apply { mkdirs() }
    private val store by lazy { CredentialStore(host.applicationContext) }
    private var back: OnBackPressedCallback? = null
    private var filePicker: androidx.activity.result.ActivityResultLauncher<Array<String>>? = null
    private class AttachSource(val uri: android.net.Uri, val mimeHint: String?)

    /** Copies content URIs into the attachments cache on a background thread, then adds chips on the UI thread.
     *  [pasted] applies paste-only naming and re-encoding; [retain] keeps a content payload (and its URI grant) alive until the copy ends. */
    private fun attachUris(sources: List<AttachSource>, pasted: Boolean, retain: Any?) {
        val takenNames = if (pasted) files.map { it.optString("name") }.toMutableList() else mutableListOf()
        // Content providers may read from the network: never copy on the UI thread.
        Thread {
            val added = mutableListOf<JSONObject>()
            var failed = false
            try {
                for (source in sources) {
                    val uri = source.uri
                    var target: File? = null
                    try {
                        var name = "Attachment"
                        var displayName: String? = null
                        host.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                            if (it.moveToFirst()) { displayName = it.getString(0); name = displayName ?: name }
                        }
                        var mime = host.contentResolver.getType(uri) ?: (if (pasted) source.mimeHint else null) ?: "application/octet-stream"
                        val destination = File(attachments, UUID.randomUUID().toString())
                        target = destination
                        var count = 0L
                        host.contentResolver.openInputStream(uri)!!.use { input -> destination.outputStream().use { output ->
                            val buffer = ByteArray(8192)
                            while (true) {
                                val n = input.read(buffer); if (n < 0) break
                                count += n; require(count <= 25L * 1024 * 1024)
                                output.write(buffer, 0, n)
                            }
                        } }
                        var finalFile = destination
                        if (pasted) {
                            if (PastedImagePolicy.needsReencode(mime)) {
                                val converted = File(attachments, UUID.randomUUID().toString())
                                val reencoded = try { reencodeImage(destination, converted) } finally { destination.delete(); target = converted }
                                mime = reencoded; finalFile = converted; count = converted.length()
                                require(count <= 25L * 1024 * 1024)
                            }
                            name = PastedImagePolicy.name(displayName, mime, takenNames)
                            takenNames.add(name)
                        }
                        added.add(JSONObject().put("path", finalFile.absolutePath).put("name", name)
                            .put("mime", mime).put("bytes", count))
                    } catch (e: Throwable) {
                        target?.delete(); failed = true
                        if (pasted) android.util.Log.w("FreddaiPasteImage", "pastedImageAttachFailed uri=$uri", e)
                        else android.util.Log.w("FreddaiAttach", "attachFailed uri=$uri", e)
                    }
                }
            } finally {
                // Referencing the payload here keeps its read grant (incl. keyboard InputContentInfo) valid for the whole copy.
                if (retain != null) android.util.Log.d("FreddaiPasteImage", "pasteCopyFinished")
            }
            host.runOnUiThread {
                for (file in added) {
                    if (files.size >= 20 || files.sumOf { it.optLong("bytes") } + file.optLong("bytes") > 100L * 1024 * 1024) {
                        discard(file.getString("path")); failed = true
                    } else files.add(file)
                }
                renderChips()
                if (failed) AlertDialog.Builder(host).setMessage(
                    if (pasted) "The pasted image could not be attached. Use up to 20 files, 25 MB each and 100 MB per message."
                    else "Some files could not be attached. Use up to 20 files, 25 MB each and 100 MB per message."
                ).setPositiveButton("OK", null).show()
            }
        }.start()
    }

    /** Decodes [source] (HEIC, BMP, ...) and writes PNG (alpha) or JPEG to [dest]; returns the output MIME type. */
    private fun reencodeImage(source: File, dest: File): String {
        val bitmap = if (android.os.Build.VERSION.SDK_INT >= 28) {
            android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(source)) { decoder, _, _ ->
                decoder.allocator = android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE
            }
        } else android.graphics.BitmapFactory.decodeFile(source.absolutePath)
        requireNotNull(bitmap) { "Image could not be decoded" }
        try {
            val png = bitmap.hasAlpha()
            dest.outputStream().use { out ->
                check(bitmap.compress(if (png) android.graphics.Bitmap.CompressFormat.PNG else android.graphics.Bitmap.CompressFormat.JPEG, 95, out)) { "Image could not be encoded" }
            }
            return if (png) "image/png" else "image/jpeg"
        } finally { bitmap.recycle() }
    }

    /** Receives pasted / keyboard-inserted / dropped content. Images are attached; anything else is returned for the default text paste. */
    private fun receiveContent(payload: androidx.core.view.ContentInfoCompat): androidx.core.view.ContentInfoCompat? {
        val clip = payload.clip
        val accepted = mutableListOf<android.content.ClipData.Item>()
        val sources = mutableListOf<AttachSource>()
        val description = clip.description
        for (i in 0 until clip.itemCount) {
            val item = clip.getItemAt(i)
            val uri = item.uri ?: continue
            val mime = try { host.contentResolver.getType(uri) } catch (e: Exception) { null }
                ?: if (clip.itemCount == 1) (0 until description.mimeTypeCount).map { description.getMimeType(it) }.firstOrNull { PastedImagePolicy.isImageMime(it) } else null
            if (PastedImagePolicy.shouldAttach(true, mime, item.text)) { accepted.add(item); sources.add(AttachSource(uri, mime)) }
        }
        if (sources.isEmpty()) return payload
        val split = payload.partition(androidx.core.util.Predicate { accepted.contains(it) })
        val attach = split.first
        if (attach != null) attachUris(sources, true, attach)
        return split.second
    }

    private fun picker(): androidx.activity.result.ActivityResultLauncher<Array<String>> {
        filePicker?.let { return it }
        return (host as AppCompatActivity).activityResultRegistry.register("freddai-attachments", ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            attachUris(uris.map { AttachSource(it, null) }, false, null)
        }.also { filePicker = it }
    }
    // Tauri retains plugin instances when Android recreates its Activity. Bind the new
    // content root and replace the shell's views while retaining the draft and models.
    private var watchedRoot: ViewGroup? = null
    private val rootListener = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
        watchedRoot?.post { ensureShell() }
    }
    override fun onResume(activity: AppCompatActivity) {
        if (host !== activity) {
            if (::dashboard.isInitialized) dashboard.dispose()
            composerRecorder?.dispose(); composerRecorder = null
            cameraPicker?.unregister(); cameraPicker = null
            host = activity
            filePicker?.unregister(); filePicker = null
            back?.remove(); back = null
            installed = false
        }
        val root = activity.findViewById<ViewGroup>(android.R.id.content)
        if (root !== watchedRoot) {
            watchedRoot?.removeOnLayoutChangeListener(rootListener)
            watchedRoot = root
            root.addOnLayoutChangeListener(rootListener)
        }
        root.post { ensureShell() }
    }
    override fun onPause(activity: AppCompatActivity) {
        if (::dashboard.isInitialized) dashboard.cancelRecording()
        composerRecorder?.cancel()
    }
    private fun ensureShell() {
        if (installed && drawer.isAttachedToWindow) return
        fun find(view: View): WebView? {
            if (view is WebView) return view
            if (view is ViewGroup) for (i in 0 until view.childCount) find(view.getChildAt(i))?.let { return it }
            return null
        }
        watchedRoot?.let { find(it) }?.let { load(it) }
    }
    private fun dp(value: Int) = (value * host.resources.displayMetrics.density).toInt()
    private fun column() = LinearLayout(host).apply { orientation = LinearLayout.VERTICAL }
    private fun button(label: String, action: () -> Unit) = Button(host, null, android.R.attr.borderlessButtonStyle).apply {
        text = label; contentDescription = label; isAllCaps = false; minWidth = dp(48); minimumWidth = dp(48); minimumHeight = dp(48)
        setOnClickListener { action() }
    }
    private fun buildCallGroup(): LinearLayout {
        val group = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL; tag = "call-group"; visibility = View.GONE; isFocusable = true }
        callWave = TextView(host).apply { text = "≋"; textSize = 18f; setPadding(dp(4), 0, dp(4), 0); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
        callTime = TextView(host).apply { textSize = 15f; typeface = android.graphics.Typeface.MONOSPACE; text = "0:00"; setPadding(dp(4), 0, dp(4), 0); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
        callMute = button("Mute") { event("threadAction", JSONObject().put("action", "mute")) }.apply { text = "🎤"; layoutParams = LinearLayout.LayoutParams(dp(48), dp(48)) }
        val hangup = button("End call") { event("threadAction", JSONObject().put("action", "hangup")) }.apply {
            text = "☎"; rotation = 135f; setTextColor(android.graphics.Color.WHITE)
            background = android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(android.graphics.Color.rgb(0xD9, 0x2D, 0x20)) }
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40)).apply { marginStart = dp(4); marginEnd = dp(4) }
        }
        group.addView(callWave); group.addView(callTime); group.addView(callMute); group.addView(hangup)
        group.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) { if (callActive) { callTime.removeCallbacks(callTick); callTime.post(callTick) } }
            override fun onViewDetachedFromWindow(v: View) { callTime.removeCallbacks(callTick); callWaveAnimator?.cancel() }
        })
        callGroup = group
        return group
    }
    private fun refreshCallTime() {
        val started = callStartedAt
        val seconds = if (started == null) 0L else ((System.currentTimeMillis() - started) / 1000).coerceAtLeast(0)
        val text = "%d:%02d".format(seconds / 60, seconds % 60)
        if (callTime.text != text) callTime.text = text
        val phase = if (callMuted) "$callPhase, muted" else callPhase
        callGroup?.contentDescription = "Master Chief call, $phase, $text"
    }
    /** Cheap and idempotent: set_mode re-invokes this with the same values; it never touches the dashboard or web view. */
    private fun applyCall() {
        val group = callGroup ?: return
        val showCall = callActive && mode in listOf("conversation", "new", "dashboard")
        navigation.findViewWithTag<View>("start-call")?.visibility = if (!callActive && mode in listOf("conversation", "new", "dashboard")) View.VISIBLE else View.GONE
        val vis = if (showCall) View.VISIBLE else View.GONE
        if (group.visibility != vis) group.visibility = vis
        callMute.text = if (callMuted) "🔇" else "🎤"
        callMute.contentDescription = if (callMuted) "Unmute" else "Mute"
        callWave.visibility = if (mode == "conversation" && host.resources.configuration.screenWidthDp < 400) View.GONE else View.VISIBLE
        callWave.setTextColor(if (callPhase == "error") android.graphics.Color.rgb(0xD9, 0x2D, 0x20) else primaryText())
        val animate = showCall && !callMuted && callPhase in listOf("listening", "hearing", "speaking", "transcribing", "working")
        if (animate) {
            if (callWaveAnimator == null) callWaveAnimator = android.animation.ObjectAnimator.ofFloat(callWave, "alpha", 1f, 0.3f).apply {
                duration = 600; repeatMode = android.animation.ValueAnimator.REVERSE; repeatCount = android.animation.ValueAnimator.INFINITE
            }
            if (callWaveAnimator?.isStarted != true) callWaveAnimator?.start()
        } else { callWaveAnimator?.cancel(); callWave.alpha = 1f }
        refreshCallTime()
        callTime.removeCallbacks(callTick)
        if (showCall) callTime.postDelayed(callTick, 1000)
    }
    private fun themeColor(attr: Int, fallback: Int): Int {
        val value = android.util.TypedValue()
        if (!host.theme.resolveAttribute(attr, value, true)) return fallback
        return if (value.resourceId != 0) host.getColorStateList(value.resourceId).defaultColor else value.data
    }
    private fun primaryText() = themeColor(android.R.attr.textColorPrimary, android.graphics.Color.GRAY)
    private fun secondaryText() = themeColor(android.R.attr.textColorSecondary, android.graphics.Color.GRAY)
    private fun subtleFill() = (primaryText() and 0x00ffffff) or 0x14000000
    private fun event(name: String, data: JSONObject = JSONObject()) = trigger(name, JSObject(data.toString()))
    private fun ui(invoke: Invoke, action: () -> Unit) = host.runOnUiThread {
        try { action(); invoke.resolve() } catch (_: Exception) { invoke.reject("Native shell operation failed") }
    }
    override fun load(webView: WebView) {
        host.runOnUiThread {
            if (installed && drawer.isAttachedToWindow) return@runOnUiThread
            val parent = webView.parent as? ViewGroup
            if (parent == null) {
                if (++installAttempts < 50) webView.postDelayed({ load(webView) }, 100)
                return@runOnUiThread
            }
            val draft = if (::editor.isInitialized) editor.text.toString() else ""
            val oldHint = if (::editor.isInitialized) editor.hint else "Message"
            val oldTitle = if (::title.isInitialized) title.text else "Freddai"
            back?.remove()
            val index = parent.indexOfChild(webView)
            val params = webView.layoutParams
            parent.removeView(webView)
            drawer = DrawerLayout(host)
            val content = column(); contentRoot = content
            mainPanel = LinearLayout(host)
            persistentSidebar = false
            // Reparent only after DrawerLayout finishes iterating its children.
            content.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> content.post {
                if (contentRoot === content) { resizeDashboardWeb(); updateSidebar() }
            } }
            navigation = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
            menuButton = button("Threads") {
                composerRecorder?.cancel(); if (::dashboard.isInitialized) dashboard.cancelRecording()
                if (backNav) { event("navBack"); return@button }
                if (persistentSidebar) sidebarView.visibility = if (sidebarView.visibility == View.VISIBLE) View.GONE else View.VISIBLE
                else drawer.openDrawer(Gravity.START)
            }.apply { text = "☰"; layoutParams = LinearLayout.LayoutParams(dp(48), dp(48)) }
            navigation.addView(menuButton)
            title = TextView(host).apply { textSize = 16f; maxLines = 2; text = oldTitle }
            val heading = column()
            heading.addView(title)
            subtitle = TextView(host).apply { textSize = 12f; maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }
            heading.addView(subtitle)
            navigation.addView(heading, LinearLayout.LayoutParams(0, -2, 1f))
            connection = button("Mac") { event("connectionTap") }
            navigation.addView(connection)
            navigation.addView(button("Start call") { event("threadAction", JSONObject().put("action", "call")) }.apply { tag = "start-call"; text = "☎"; layoutParams = LinearLayout.LayoutParams(dp(48), dp(48)) })
            navigation.addView(buildCallGroup())
            navigation.addView(button("More") { showActions() }.apply { text = "⋮"; tag = "more"; layoutParams = LinearLayout.LayoutParams(dp(48), dp(48)) })
            navigation.addView(button("Close conversation") { event("threadAction", JSONObject().put("action", "closeSheet")) }.apply {
                text = "×"
                contentDescription = "Close conversation"
                tag = "close-sheet"
                layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
            })
            sheetHandle = FrameLayout(host).apply {
                tag = "sheet-drag-handle"; visibility = View.GONE
                contentDescription = "Drag handle"; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                isClickable = false; isFocusable = false
                addView(View(host).apply {
                    background = android.graphics.drawable.GradientDrawable().apply {
                        cornerRadius = dp(2).toFloat()
                        setColor(androidx.core.graphics.ColorUtils.setAlphaComponent(secondaryText(), 0x66))
                    }
                }, FrameLayout.LayoutParams(dp(36), dp(4), Gravity.CENTER))
            }.also { content.addView(it, LinearLayout.LayoutParams(-1, dp(32))) }
            content.addView(navigation)
            contentWebView = webView
            content.addView(webView, LinearLayout.LayoutParams(-1, 0, 1f))
            if (::dashboard.isInitialized) dashboard.dispose()
            dashboard = DashboardView(host as AppCompatActivity, { event("dashboardAction", it) }, { event("voiceError", JSONObject().put("message", it)) })
            dashboard.apply(dashboardModel); dashboard.setVoice(voiceEnabled)
            content.addView(dashboard, LinearLayout.LayoutParams(-1, 0, 0.62f))
            composer = column()
            chips = LinearLayout(host)
            composer.addView(HorizontalScrollView(host).apply { addView(chips) })
            val row = LinearLayout(host).apply { gravity = Gravity.BOTTOM }
            row.addView(button("Attach") { showAttachments() }.apply { text = "+"; textSize = 24f; layoutParams = LinearLayout.LayoutParams(dp(48), dp(48)) })
            editor = androidx.appcompat.widget.AppCompatEditText(host).apply {
                ViewCompat.setOnReceiveContentListener(this, arrayOf("image/*", "text/*")) { _, payload -> receiveContent(payload) }
                setOnKeyListener { _, key, event ->
                    val steer = key == android.view.KeyEvent.KEYCODE_ENTER && (event.isCtrlPressed || event.isMetaPressed) && !event.isShiftPressed && !event.isAltPressed
                    if (steer && event.action == android.view.KeyEvent.ACTION_DOWN && event.repeatCount == 0) sendComposer(true)
                    steer
                }
                hint = oldHint; setText(draft); minLines = 1; maxLines = 6
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
                addTextChangedListener(object : android.text.TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                    override fun afterTextChanged(s: android.text.Editable?) { if (s.isNullOrEmpty()) voiceOrigin = false }
                })
            }
            composer.addView(editor, LinearLayout.LayoutParams(-1, -2))
            row.addView(button("Send") { sendComposer() }.apply { primaryAction(); pressable(0.92f); sendButton = this })
            voiceStatus = RecordingStatusView(host).apply { textSize = 13f; gravity = Gravity.BOTTOM or Gravity.RIGHT; setPadding(0, 0, dp(56), dp(14)); visibility = View.GONE }
            val transcriptionStatus = TextView(host).apply {
                textSize = 14f; text = "Transcribing…"; visibility = View.GONE
                gravity = Gravity.CENTER_VERTICAL or Gravity.LEFT
                typeface = android.graphics.Typeface.MONOSPACE
                val dark = resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK == android.content.res.Configuration.UI_MODE_NIGHT_YES
                setTextColor(if (dark) android.graphics.Color.rgb(87, 214, 140) else android.graphics.Color.rgb(20, 122, 69))
                setPadding(dp(20), 0, dp(48), 0)
                background = android.graphics.drawable.GradientDrawable().apply {
                    cornerRadius = dp(22).toFloat(); setColor(if (dark) android.graphics.Color.rgb(49, 50, 57) else android.graphics.Color.rgb(250, 250, 252))
                }
                contentDescription = "Transcribing"
            }
            composer.clipChildren = false
            composer.clipToPadding = false
            content.clipChildren = false
            val microphone = button("Dictate") {}.apply { primaryAction(); text = ""; setCompoundDrawablesWithIntrinsicBounds(android.R.drawable.ic_btn_speak_now, 0, 0, 0); contentDescription = "Dictate message. Hold and release to send. Tap to record until Send or Cancel." }
            composerRecorder?.dispose()
            val recordingRow = FrameLayout(host).apply { clipChildren = false; clipToPadding = false }
            val recordingCancel = button("Cancel recording") { composerRecorder?.cancel() }.apply { text = "×"; visibility = View.GONE }
            val recordingSend = button("Send recording") { composerRecorder?.send() }.apply { primaryAction(); text = "↑"; visibility = View.GONE }
            val cancelColors = recordingCancel.textColors
            composerRecorder = ComposerRecorder(host as AppCompatActivity, microphone, { status ->
                voiceStatus.showWaveform = status.isNotEmpty() && status != "Transcribing…"
                recordingCancel.visibility = if (voiceStatus.showWaveform) View.VISIBLE else View.GONE
                recordingSend.visibility = recordingCancel.visibility
                recordingRow.layoutParams = LinearLayout.LayoutParams(-1, dp(if (voiceStatus.showWaveform) 112 else 48))
                voiceStatus.text = status; voiceStatus.invalidate(); voiceStatus.visibility = if (voiceStatus.showWaveform) View.VISIBLE else View.GONE
                val transcribing = status == "Transcribing…"
                val wasTranscribing = transcriptionStatus.visibility == View.VISIBLE
                transcriptionStatus.animate().cancel()
                if (transcribing) {
                    transcriptionStatus.alpha = 1f; transcriptionStatus.translationY = 0f
                    transcriptionStatus.visibility = View.VISIBLE
                } else if (wasTranscribing && status.isEmpty()) {
                    val motion = android.os.Build.VERSION.SDK_INT < 26 || android.animation.ValueAnimator.areAnimatorsEnabled()
                    transcriptionStatus.animate().alpha(0f).translationY(if (motion) -dp(22).toFloat() else 0f).setDuration(if (motion) 250L else 0L).withEndAction {
                        transcriptionStatus.visibility = View.GONE
                        transcriptionStatus.translationY = 0f
                    }.start()
                } else transcriptionStatus.visibility = View.GONE
            }, { path, duration ->
                val capturedText = editor.text.toString()
                val capturedFiles = JSONArray(files)
                editor.setText(""); files.clear(); renderChips()
                event("voiceRecorded", JSONObject().put("path", path).put("durationMs", duration).put("text", capturedText).put("files", capturedFiles))
            }, { message ->
                event("voiceError", JSONObject().put("message", message))
            }, { level -> voiceStatus.level = level; voiceStatus.invalidate() }, { progress ->
                val sendAmount = progress.coerceIn(0f, 1f)
                val cancelAmount = (-progress).coerceIn(0f, 1f)
                recordingSend.scaleX = 1 + sendAmount; recordingSend.scaleY = 1 + sendAmount
                recordingCancel.scaleX = 1 + 0.5f * cancelAmount; recordingCancel.scaleY = 1 + 0.5f * cancelAmount
                recordingCancel.setTextColor(androidx.core.graphics.ColorUtils.blendARGB(cancelColors.defaultColor, android.graphics.Color.RED, cancelAmount))
                voiceStatus.sendProgress = sendAmount; voiceStatus.invalidate()
            })
            composerRecorder?.sendTarget = recordingSend
            composerRecorder?.update(voiceEnabled, voiceBusy)
            row.addView(microphone, LinearLayout.LayoutParams(dp(48), dp(48)))
            fun setting(label: String, icon: Int, action: String) = ImageButton(host).apply {
                contentDescription = label; setImageResource(icon)
                setBackgroundColor(android.graphics.Color.TRANSPARENT)
                layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
                setOnClickListener { event("threadAction", JSONObject().put("action", action)) }
            }
            fun textSetting(label: String, action: String) = Button(host).apply {
                text = label; textSize = 11f; isAllCaps = false; maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; minWidth = 0; setPadding(dp(2), 0, dp(2), 0)
                setBackgroundColor(android.graphics.Color.TRANSPARENT)
                layoutParams = LinearLayout.LayoutParams(dp(64), dp(48))
                setOnClickListener { event("threadAction", JSONObject().put("action", action)) }
            }
            agentButton = textSetting("Agent", "agent")
            modelButton = textSetting("Normal", "model")
            accessButton = setting("Permissions", android.R.drawable.ic_lock_lock, "permissions")
            row.addView(agentButton, 1); row.addView(modelButton, 2); row.addView(accessButton, 3)
            row.addView(Space(host), 4, LinearLayout.LayoutParams(0, 1, 1f))
            recordingRow.addView(row, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM))
            recordingRow.addView(voiceStatus, FrameLayout.LayoutParams(-1, dp(128), Gravity.BOTTOM))
            recordingRow.addView(recordingCancel, FrameLayout.LayoutParams(dp(44), dp(44), Gravity.BOTTOM or Gravity.RIGHT).apply { rightMargin = dp(180); bottomMargin = dp(2) })
            recordingRow.addView(recordingSend, FrameLayout.LayoutParams(dp(44), dp(44), Gravity.BOTTOM or Gravity.RIGHT).apply { rightMargin = dp(2); bottomMargin = dp(66) })
            composer.addView(recordingRow, LinearLayout.LayoutParams(-1, dp(48)))
            recordingRow.addView(transcriptionStatus, 0, FrameLayout.LayoutParams(dp(224), dp(44), Gravity.BOTTOM or Gravity.RIGHT).apply { bottomMargin = dp(2) })
            content.addView(composer)
            renderSettings()
            mainPanel.addView(content, LinearLayout.LayoutParams(0, -1, 1f))
            drawer.addView(mainPanel, DrawerLayout.LayoutParams(-1, -1))
            val sidebar = column().apply { val color = android.util.TypedValue()
                host.theme.resolveAttribute(android.R.attr.colorBackground, color, true)
                setBackgroundColor(color.data) }
            sidebarView = sidebar
            val headerRow = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL; setPadding(dp(12), 0, 0, 0) }
            headerRow.addView(TextView(host).apply { text = "Freddai"; textSize = 20f; setTypeface(typeface, android.graphics.Typeface.BOLD); setSingleLine(true) }, LinearLayout.LayoutParams(0, -2, 1f))
            fun headerIcon(label: String, icon: Int, action: () -> Unit) = ImageButton(host).apply {
                contentDescription = label; setImageResource(icon); imageTintList = android.content.res.ColorStateList.valueOf(secondaryText())
                setBackgroundColor(android.graphics.Color.TRANSPARENT); setOnClickListener { action() }
            }
            headerRow.addView(headerIcon("Add project", android.R.drawable.ic_menu_add) { composerRecorder?.cancel(); event("newThread", JSONObject().put("project", "freddai:add-project")); closeDrawer() }, LinearLayout.LayoutParams(dp(48), dp(48)))
            headerRow.addView(headerIcon("Settings", android.R.drawable.ic_menu_preferences) { closeDrawer(); event("threadAction", JSONObject().put("action", "organization")) }, LinearLayout.LayoutParams(dp(48), dp(48)))
            sidebar.addView(headerRow)
            fun tile(label: String, action: () -> Unit) = button(label, action).apply {
                gravity = Gravity.START or Gravity.CENTER_VERTICAL; setTextColor(primaryText()); minimumHeight = dp(48); setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                background = android.graphics.drawable.GradientDrawable().apply { cornerRadius = dp(10).toFloat(); setColor(subtleFill()) }
            }
            val navigation = LinearLayout(host).apply { setPadding(dp(12), 0, dp(12), dp(4)) }
            navigation.addView(tile("Dashboard") { event("dashboard"); closeDrawer() }.also { dashboardTile = it }, LinearLayout.LayoutParams(0, dp(48), 1f))
            commanderTile = tile("Master Chief") { composerRecorder?.cancel(); event("selectThread", JSONObject().put("id", "commander:open")); closeDrawer() }.apply { visibility = View.GONE }
            navigation.addView(commanderTile, LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginStart = dp(8) })
            sidebar.addView(navigation)
            sidebar.addView(tile("Global search") {
                composerRecorder?.cancel(); event("selectThread", JSONObject().put("id", "search:open")); closeDrawer()
                // Let the WebView take focus and raise the IME so the web search input can focus.
                contentWebView.postDelayed({
                    contentWebView.requestFocus()
                    (host.getSystemService(Context.INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager)
                        .showSoftInput(contentWebView, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT)
                }, 250)
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(48)))
            val filters = LinearLayout(host)
            viewFilter = button("Projects") {
                AlertDialog.Builder(host).setTitle("Thread view")
                    .setSingleChoiceItems(arrayOf("Projects", "Recent"), if (currentView() == "recent") 1 else 0) { dialog, index ->
                        setView(if (index == 1) "recent" else "projects"); dialog.dismiss()
                    }.show()
            }
            filters.addView(viewFilter)
            filters.addView(button("Workspace") { filter("workspaceOptions", "workspace") })
            filters.addView(button("Project") { filter("projectOptions", "project") })
            filters.addView(button("Status") { filter("statusOptions", "status") })
            sidebar.addView(filters)
            filterChips = LinearLayout(host).apply { setPadding(dp(12), 0, dp(12), 0); gravity = Gravity.CENTER_VERTICAL }
            filterChipsScroll = HorizontalScrollView(host).apply { isHorizontalScrollBarEnabled = false; visibility = View.GONE; addView(filterChips) }
            sidebar.addView(filterChipsScroll)
            sidebar.addView(button("New thread") { composerRecorder?.cancel(); event("newThread", JSONObject().put("project", "")); closeDrawer() })
            list = column(); sidebar.addView(ScrollView(host).apply { addView(list) }, LinearLayout.LayoutParams(-1, 0, 1f))
            // Keep the direct drawer child stable: ViewDragHelper retains it while settling.
            drawerSurface = FrameLayout(host).apply { addView(sidebar, FrameLayout.LayoutParams(-1, -1)) }
            drawer.addView(drawerSurface, DrawerLayout.LayoutParams(dp(320), -1, Gravity.START))
            parent.addView(drawer, index, params)
            ViewCompat.setOnApplyWindowInsetsListener(drawer) { _, insets ->
                val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
                content.setPadding(bars.left, if (threadSheet != null) 0 else bars.top, bars.right, maxOf(bars.bottom, keyboard.bottom))
                sidebar.setPadding(bars.left, bars.top, 0, maxOf(bars.bottom, keyboard.bottom))
                WindowInsetsCompat.CONSUMED
            }
            ViewCompat.requestApplyInsets(drawer)
            host.window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            back = object : OnBackPressedCallback(false) {
                override fun handleOnBackPressed() { if (drawer.isDrawerOpen(Gravity.START)) closeDrawer() else if (mode == "new") host.moveTaskToBack(true) else event("navBack") }
            }.also { callback -> val activity = host as AppCompatActivity; activity.onBackPressedDispatcher.addCallback(activity, callback) }
            registerCamera()
            picker() // Register before the first attachment request.
            renderThreads(); renderChips()
            applyMode(); installed = true
        }
    }
    private fun closeDrawer() {
        (host.getSystemService(Activity.INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager)
            .hideSoftInputFromWindow(sidebarView.windowToken, 0)
        if (!persistentSidebar) drawer.closeDrawer(Gravity.START)
    }
    private fun resizeDashboardWeb() {
        if (!::contentWebView.isInitialized || !::dashboard.isInitialized) return
        val embedded = mode == "dashboard" && !dashboardModel.optBoolean("expanded")
        val target: ViewGroup = if (embedded) dashboard.workspace else contentRoot
        if (contentWebView.parent !== target) {
            (contentWebView.parent as? ViewGroup)?.removeView(contentWebView)
            if (embedded) target.addView(contentWebView, FrameLayout.LayoutParams(-1, -1))
            else contentRoot.addView(contentWebView, contentRoot.indexOfChild(navigation) + 1, LinearLayout.LayoutParams(-1, 0, 1f))
        }
        if (embedded && contentWebView.layoutParams.height != -1) contentWebView.layoutParams = FrameLayout.LayoutParams(-1, -1)
    }
    private fun updateSidebar() {
        if (!::sidebarView.isInitialized || !drawer.isAttachedToWindow) return
        val density = host.resources.displayMetrics.density
        val wide = !sheetNavigation && mode != "other" && host.resources.configuration.smallestScreenWidthDp >= 600 && drawer.width / density >= 900 && drawer.width > drawer.height
        if (wide == persistentSidebar) return
        drawer.closeDrawer(Gravity.START, false)
        (sidebarView.parent as? ViewGroup)?.removeView(sidebarView)
        persistentSidebar = wide
        sidebarView.visibility = View.VISIBLE
        if (wide) mainPanel.addView(sidebarView, 0, LinearLayout.LayoutParams(dp(320), -1))
        else drawerSurface.addView(sidebarView, FrameLayout.LayoutParams(-1, -1))
        drawer.setDrawerLockMode(if (wide || sheetNavigation || mode == "other") DrawerLayout.LOCK_MODE_LOCKED_CLOSED else DrawerLayout.LOCK_MODE_UNLOCKED)
    }
    private fun applyMode() {
        val visible = mode != "other"
        if (mode != "conversation" && mode != "new") composerRecorder?.cancel()
        if (mode != "dashboard" || dashboardModel.optBoolean("expanded")) dashboard.cancelRecording()
        dashboard.visibility = if (mode == "dashboard" && !dashboardModel.optBoolean("expanded")) View.VISIBLE else View.GONE
        resizeDashboardWeb()
        applyCall()
        navigation.findViewWithTag<View>("close-sheet")?.visibility = if (sheetNavigation && mode == "conversation") View.VISIBLE else View.GONE
        navigation.findViewWithTag<View>("more")?.visibility = if (mode == "callReview") View.GONE else View.VISIBLE
        navigation.visibility = if (visible) View.VISIBLE else View.GONE
        composer.visibility = if (mode == "conversation" || mode == "new") View.VISIBLE else View.GONE
        if (::menuButton.isInitialized) {
            menuButton.visibility = if (mode == "project" || mode == "callReview" || (sheetNavigation && !backNav)) View.GONE else View.VISIBLE
            menuButton.text = if (backNav) "←" else "☰"
            menuButton.contentDescription = if (backNav) "Back" else "Threads"
        }
        drawer.setDrawerLockMode(if (visible && !sheetNavigation && !persistentSidebar && mode != "project" && mode != "callReview" && !backNav) DrawerLayout.LOCK_MODE_UNLOCKED else DrawerLayout.LOCK_MODE_LOCKED_CLOSED)
        back?.isEnabled = visible
        updateSidebar()
    }
    @Command fun ping(invoke: Invoke) { host.runOnUiThread { ensureShell(); invoke.resolve(JSObject().put("installed", installed && drawer.isAttachedToWindow).put("nativeDashboardContent", true).put("threadSheet", true).put("newThreadSheet", true).put("projectSheet", true)) } }
    @Command fun setMode(invoke: Invoke) = ui(invoke) {
        val args = invoke.getArgs()
        val delegate = (host as? AppCompatActivity)?.delegate
        val nightMode = if (args.optBoolean("forceLight")) androidx.appcompat.app.AppCompatDelegate.MODE_NIGHT_NO else androidx.appcompat.app.AppCompatDelegate.MODE_NIGHT_UNSPECIFIED
        if (delegate != null && delegate.localNightMode != nightMode) delegate.localNightMode = nightMode
        if (args.optString("mode", "other") !in listOf("new", "conversation", "commander")) composerRecorder?.cancel()
        // Commander is a conversation with its own web header; Android has no transparent-bar variant, so it uses the plain conversation chrome.
        val nextMode = args.optString("mode", "other")
        val wantsSheet = args.optBoolean("threadSheet") && nextMode in listOf("new", "conversation", "commander", "project", "callReview")
        if (wantsSheet) openThreadSheet()
        backNav = args.optBoolean("back", false)
        sheetNavigation = wantsSheet
        mode = args.optString("mode", "other").let { if (it == "commander") "conversation" else it }
        val call = args.optJSONObject("call")
        callActive = call?.optBoolean("active", false) ?: false
        callMuted = call?.optBoolean("muted", false) ?: false
        callPhase = call?.optString("phase", "idle") ?: "idle"
        callStartedAt = call?.optDouble("startedAt", Double.NaN)?.takeIf { !it.isNaN() }?.toLong()
        title.text = if (mode == "callReview") "Review command" else args.optString("title", "Freddai"); editor.hint = args.optString("placeholder", "Message")
        applyMode()
        if (!wantsSheet) {
            sheetDestinationReady = true
            threadSheet?.dismiss()
            revealSheetDestination()
        }
        if (!sheetNavigation && mode != "other" && mode != "project" && mode != "callReview" && args.optBoolean("openDrawer")) {
            if (persistentSidebar) sidebarView.visibility = View.VISIBLE else drawer.openDrawer(Gravity.START)
        }
    }
    @Command fun setConnection(invoke: Invoke) = ui(invoke) {
        val args = invoke.getArgs(); val state = args.optString("state")
        connection.text = when (state) { "ok" -> "Mac ●"; "down" -> "Mac ○"; else -> "Mac …" }
        connection.contentDescription = if (args.isNull("message")) "Mac connection: $state" else args.getString("message")
    }
    private fun renderSettings() {
        if (!::modelButton.isInitialized) return
        val project = meta.optString("project")
        val label = listOf(meta.optString("attention"), project).filter { it.isNotBlank() }.joinToString(" · ")
        subtitle.text = android.text.SpannableString(label).apply {
            if (project.isNotBlank()) {
                val start = length - project.length
                setSpan(android.text.style.StyleSpan(android.graphics.Typeface.BOLD), start, length, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                runCatching { android.graphics.Color.parseColor(meta.optString("projectColor")) }.getOrNull()?.let {
                    setSpan(android.text.style.ForegroundColorSpan(it), start, length, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
            }
        }
        subtitle.visibility = if (subtitle.text.isEmpty()) View.GONE else View.VISIBLE
        for ((button, key) in listOf< Pair<android.view.View, String> >(agentButton to "agent", modelButton to "model", accessButton to "access")) {
            button.visibility = if (meta.isNull(key) || !meta.has(key)) View.GONE else View.VISIBLE
            button.isEnabled = !meta.optBoolean("controlsDisabled", false)
            if (button is Button) button.text = meta.optString(key)
            button.contentDescription = (if (key == "model") "Difficulty: " else "Permissions: ") + meta.optString(key)
        }
        modelButton.visibility = View.GONE
        agentButton.text = listOf(meta.optString("agent", ""), meta.optString("model", "")).filter { it.isNotBlank() }.joinToString(" · ") + " ▾"
        agentButton.contentDescription = "Assistant and difficulty: " + agentButton.text
    }
    @Command fun setDashboard(invoke: Invoke) = ui(invoke) {
        dashboardModel = invoke.getArgs().getJSONObject("model"); dashboard.apply(dashboardModel); applyMode()
    }
    @Command fun setThreadMeta(invoke: Invoke) = ui(invoke) { meta = invoke.getArgs().getJSONObject("meta"); renderSettings() }
    @Command fun setThreads(invoke: Invoke) = ui(invoke) {
        model = invoke.getArgs().getJSONObject("model")
        renderThreads()
    }
    private var pendingView: String? = null
    private fun currentView() = pendingView ?: model.optString("view", "projects")
    private fun renderViewToggle() {
        viewFilter.text = if (currentView() == "recent") "Recent" else "Projects"
        viewFilter.contentDescription = "Thread view: ${viewFilter.text}"
    }
    private fun setView(view: String) {
        if (currentView() == view) return
        pendingView = view; renderViewToggle(); renderThreads(); event("setView", JSONObject().put("view", view))
    }
    private fun renderRecent(key: String = "recent", bottom: Boolean = false) {
        val recent = model.optJSONObject(key) ?: JSONObject()
        val threads = recent.optJSONArray("threads") ?: JSONArray()
        val page = { action: String -> event("recentPage", JSONObject().put("action", action).apply { if (bottom) put("section", "bottom") }) }
        if (bottom) {
            if (threads.length() == 0) return
            list.addView(TextView(host).apply {
                text = "Recent"; textSize = 18f; setTypeface(typeface, android.graphics.Typeface.BOLD)
                alpha = 0.7f; setPadding(dp(12), dp(24), dp(12), dp(4)); isFocusable = true
                accessibilityDelegate = object : View.AccessibilityDelegate() {
                    override fun onInitializeAccessibilityNodeInfo(host: View, info: android.view.accessibility.AccessibilityNodeInfo) { super.onInitializeAccessibilityNodeInfo(host, info); info.isHeading = true }
                }
            })
        } else if (threads.length() == 0) {
            list.addView(TextView(host).apply { text = "No recent threads"; gravity = Gravity.CENTER; setPadding(dp(12), dp(24), dp(12), dp(24)) })
        }
        for (i in 0 until threads.length()) { val thread = threads.getJSONObject(i); addThreadRow(thread, thread.optString("projectLabel")) }
        if (recent.optInt("remaining") > 0) list.addView(button("Show more") { page("more") })
        if (recent.optBoolean("expanded")) list.addView(button("Show less") { page("less") })
    }
    private fun addThreadRow(thread: JSONObject, tag: String? = null) {
        val id = thread.getString("id")
                val status = thread.optString("status")
        val spoken = threadStatusLabel(status, thread.optBoolean("unread"))
        val row = LinearLayout(host).apply {
            gravity = Gravity.CENTER_VERTICAL; minimumHeight = dp(48); isClickable = true; isFocusable = true
            contentDescription = listOf(if (thread.optBoolean("pinned")) "Pinned" else "", thread.getString("title"), tag ?: "", spoken, if (thread.optBoolean("scheduled")) "Scheduled task" else "").filter { it.isNotEmpty() }.joinToString(", ")
            alpha = if (thread.optBoolean("faded")) 0.65f else 1f
            isSelected = id == model.optString("selectedId")
            val highlight = android.util.TypedValue(); host.theme.resolveAttribute(if (isSelected) android.R.attr.colorControlHighlight else android.R.attr.selectableItemBackground, highlight, true)
            if (isSelected) setBackgroundColor(highlight.data) else setBackgroundResource(highlight.resourceId)
            setOnClickListener { composerRecorder?.cancel(); event("selectThread", JSONObject().put("id", id)); closeDrawer() }
            pressable(0.98f)
            if (thread.has("pinned")) setOnLongClickListener {
                val pinned = thread.optBoolean("pinned")
                android.app.AlertDialog.Builder(host).setItems(arrayOf(if (pinned) "Unpin thread" else "Pin thread")) { _, _ ->
                    event("threadAction", JSONObject().put("thread", id).put("action", if (pinned) "unpin" else "pin"))
                }.show()
                true
            }
        }
        val before = statusBefore[id]; lastStatus[id] = status
        val dot = threadStatusIndicator(host, status, thread.optBoolean("unread"), before, row)
        row.addView(dot, LinearLayout.LayoutParams(dp(20), dp(48)))
        val titles = column().apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
        titles.addView(TextView(host).apply {
            text = thread.getString("title"); textSize = 16f; setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
            if (thread.optBoolean("unread")) setTypeface(typeface, android.graphics.Typeface.BOLD)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        })
        if (!tag.isNullOrEmpty()) titles.addView(TextView(host).apply {
            text = tag; textSize = 12f; setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
            runCatching { android.graphics.Color.parseColor(thread.optString("projectColor")) }.getOrNull()?.let { setTextColor(it) }
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        })
        row.addView(titles, LinearLayout.LayoutParams(0, -2, 1f))
        if (thread.optBoolean("pinned")) row.addView(TextView(host).apply {
            text = "📌"; textSize = 14f
            contentDescription = "Unpin thread"
            setOnClickListener { event("threadAction", JSONObject().put("thread", id).put("action", "unpin")) }
            gravity = Gravity.CENTER
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
        }, LinearLayout.LayoutParams(dp(48), dp(48)))
        if (thread.optBoolean("scheduled")) row.addView(android.widget.ImageView(host).apply {
            setImageResource(android.R.drawable.ic_menu_recent_history)
            imageTintList = android.content.res.ColorStateList.valueOf(0xff8e8e93.toInt())
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }, LinearLayout.LayoutParams(dp(20), dp(20)).apply { marginStart = dp(8); marginEnd = dp(8) })
        list.addView(row, LinearLayout.LayoutParams(-1, -2))
    }
    private fun renderThreads() {
        statusBefore = HashMap(lastStatus)
        list.removeAllViews()
        if (pendingView != null && pendingView == model.optString("view", "projects")) pendingView = null
        renderViewToggle(); renderHeaderExtras()
        if (currentView() == "recent") { renderRecent() } else {
            renderGroups()
            renderRecent("recentSection", bottom = true)
        }
        renderProductUsage()
    }
    private fun renderProductUsage() {
        val usage = model.optJSONArray("productUsage") ?: JSONArray()
        if (usage.length() == 0) return
        val dark = (host.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES
        val surface = if (dark) 0xC018181C.toInt() else 0xC0F5F5F7.toInt()
        val footer = LinearLayout(host).apply {
            orientation = LinearLayout.VERTICAL
            background = android.graphics.drawable.GradientDrawable(
                android.graphics.drawable.GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(android.graphics.Color.TRANSPARENT, surface)
            )
        }
        list.addView(footer)
        val heading = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL; setPadding(dp(12), 0, dp(12), 0) }
        heading.addView(TextView(host).apply { text = "Usage"; textSize = 12f }, LinearLayout.LayoutParams(0, -2, 1f))
        heading.addView(button("Details ›") {
            val details = (0 until usage.length()).joinToString("\n\n────────\n\n") { usage.getJSONObject(it).optString("details") }
            AlertDialog.Builder(host).setTitle("Product usage").setMessage(details).setPositiveButton("Done", null).show()
        }.apply { textSize = 12f; minHeight = dp(28); minimumHeight = dp(28); setPadding(dp(8), 0, dp(8), 0) })
        footer.addView(heading)
        val secondary = if (dark) android.graphics.Color.rgb(185, 185, 193) else android.graphics.Color.rgb(88, 88, 96)
        for (i in 0 until usage.length() step 2) {
            val row = LinearLayout(host).apply { setPadding(dp(12), 0, dp(12), dp(4)) }
            for (j in i until minOf(i + 2, usage.length())) {
                val product = usage.getJSONObject(j)
                val card = LinearLayout(host).apply {
                    orientation = LinearLayout.VERTICAL
                    contentDescription = product.optString("product") + ", " + product.optString("name") + ", " + product.optString("capacity") + ", " + product.optString("reset")
                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
                }
                fun str(key: String): String? = if (product.isNull(key)) null else product.optString(key).takeIf { it.isNotEmpty() && it != "null" }
                val session = str("session"); val weekly = str("weekly"); val status = str("status")
                val legacy = session == null && weekly == null && status == null
                val staleNote = if (product.optBoolean("stale")) ", last known reading" else ""
                if (!legacy) card.contentDescription = listOfNotNull(
                    product.optString("product"), product.optString("name"), status,
                    session?.let { "5 hour, $it" }, weekly?.let { "Week, $it" }
                ).joinToString(", ") + staleNote
                val summary = str("summary")
                if (summary != null) {
                    card.contentDescription = product.optString("product") + ", " + product.optString("name") + ", " + summary + staleNote
                    val line = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
                    line.addView(object : View(host) {
                        override fun onDraw(canvas: android.graphics.Canvas) {
                            super.onDraw(canvas)
                            val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { style = android.graphics.Paint.Style.STROKE; strokeWidth = dp(2).toFloat(); color = secondary; alpha = 60 }
                            val bounds = android.graphics.RectF(dp(2).toFloat(), dp(2).toFloat(), dp(24).toFloat(), dp(24).toFloat())
                            canvas.drawOval(bounds, paint)
                            if (!product.isNull("remaining")) {
                                val remaining = product.optDouble("remaining").coerceIn(0.0, 100.0)
                                paint.color = if (remaining <= 10) android.graphics.Color.rgb(233, 182, 103) else try { android.graphics.Color.parseColor(product.optString("color")) } catch (_: Exception) { secondary }
                                paint.alpha = if (product.optBoolean("stale")) 115 else 255
                                canvas.drawArc(bounds, -90f, (remaining * 3.6).toFloat(), false, paint)
                            }
                        }
                    }, LinearLayout.LayoutParams(dp(26), dp(26)))
                    val text = LinearLayout(host).apply { orientation = LinearLayout.VERTICAL }
                    text.addView(TextView(host).apply { this.text = product.optString("product") + " · " + product.optString("name"); textSize = 12f; setTextColor(secondary) })
                    text.addView(TextView(host).apply { this.text = summary; textSize = 12f; maxLines = 2 })
                    line.addView(text, LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(6) })
                    card.addView(line)
                } else if (!legacy) {
                    card.addView(TextView(host).apply {
                        text = product.optString("product") + " · " + product.optString("name"); textSize = 12f
                        setTextColor(secondary); setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
                    })
                    if (status != null) {
                        card.addView(TextView(host).apply {
                            text = status; textSize = 12f; setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                            setTextColor(if (status.contains("sign-in expired", ignoreCase = true)) android.graphics.Color.rgb(222, 150, 36) else secondary)
                        })
                    } else {
                        for ((caption, value, key) in listOf(Triple("5h", session, "sessionRemaining"), Triple("Week", weekly, "weeklyRemaining"))) {
                            if (value == null) continue
                            val remaining = if (product.isNull(key)) null else product.optDouble(key)
                            val line = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
                            line.addView(TextView(host).apply { text = caption; textSize = 12f; setTextColor(secondary); setTypeface(null, android.graphics.Typeface.BOLD) })
                            line.addView(TextView(host).apply {
                                text = value; textSize = 12f; gravity = Gravity.END
                                setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                            }, LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(6) })
                            card.addView(line)
                            card.addView(ProgressBar(host, null, android.R.attr.progressBarStyleHorizontal).apply {
                                max = 100; progress = (100 - (remaining ?: 100.0)).coerceIn(0.0, 100.0).toInt()
                                progressTintList = android.content.res.ColorStateList.valueOf(if (remaining != null && remaining < 20) android.graphics.Color.rgb(222, 150, 36) else secondary)
                            }, LinearLayout.LayoutParams(-1, dp(2)).apply { topMargin = dp(2); bottomMargin = dp(3) })
                        }
                    }
                } else {
                    val top = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
                    card.addView(TextView(host).apply {
                        text = product.optString("product") + " · " + product.optString("name"); textSize = 12f
                        setTextColor(secondary); setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
                    })
                    top.addView(TextView(host).apply {
                        text = product.optString("capacity"); textSize = 12f
                        setTypeface(null, android.graphics.Typeface.BOLD)
                        if (product.isNull("remaining")) setTextColor(secondary)
                    })
                    top.addView(TextView(host).apply {
                        text = if (product.isNull("remaining")) "" else product.optString("reset").replace("Resets in ", "Reset ")
                        textSize = 12f; setTextColor(secondary); gravity = Gravity.END
                    }, LinearLayout.LayoutParams(0, -2, 1f))
                    card.addView(top)
                    card.addView(ProgressBar(host, null, android.R.attr.progressBarStyleHorizontal).apply {
                        max = 100; progress = product.optDouble("remaining", 0.0).toInt()
                        progressTintList = android.content.res.ColorStateList.valueOf(if (!product.isNull("remaining") && progress < 20) android.graphics.Color.rgb(222, 150, 36) else secondary)
                    }, LinearLayout.LayoutParams(-1, dp(2)).apply { topMargin = dp(3); bottomMargin = dp(3) })
                }
                row.addView(card, LinearLayout.LayoutParams(0, -2, 1f).apply { if (j > i) leftMargin = dp(8) })
            }
            if (i + 1 == usage.length()) row.addView(View(host), LinearLayout.LayoutParams(0, -2, 1f).apply { leftMargin = dp(8) })
            footer.addView(row)
        }
    }

    private fun renderGroups() {
        val groups = model.optJSONArray("groups") ?: JSONArray()
        for (i in 0 until groups.length()) {
            val group = groups.getJSONObject(i); val project = group.getString("project")
            val collapsed = project in collapsedProjects
            val projectRow = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
            if (group.optString("kind") == "commander") continue // Shown as the Commander tile in the drawer header.
            projectRow.addView(button("${if (collapsed) "▸" else "▾"} ${group.getString("label")}") {
                if (!collapsedProjects.add(project)) collapsedProjects.remove(project)
                val scrollY = list.parent.let { it as? android.widget.ScrollView }?.scrollY ?: 0
                renderThreads()
                (list.parent as? android.widget.ScrollView)?.post { (list.parent as? android.widget.ScrollView)?.scrollTo(0, scrollY) }
            }.apply { contentDescription = "${group.getString("label")}, ${if (collapsed) "collapsed" else "expanded"}"; runCatching { android.graphics.Color.parseColor(group.optString("color")) }.getOrNull()?.let { setTextColor(it) }; textSize = 18f; gravity = Gravity.START or Gravity.CENTER_VERTICAL; setPadding(dp(12), dp(16), dp(12), dp(4)) }, LinearLayout.LayoutParams(0, -2, 1f))
            if (group.optBoolean("canStart")) projectRow.addView(button("+") { composerRecorder?.cancel(); event("newThread", JSONObject().put("project", project)); closeDrawer() }.apply { contentDescription = "New thread in ${group.getString("label")}" }, LinearLayout.LayoutParams(dp(48), dp(48)))
            if (model.optBoolean("canReorderProjects") && project.isNotEmpty()) {
                val handle = button("≡") {}.apply {
                    contentDescription = "Drag to reorder ${group.getString("label")}"
                    setOnLongClickListener {
                        startDragAndDrop(android.content.ClipData.newPlainText("Freddai project", project), android.view.View.DragShadowBuilder(this), project, 0)
                    }
                }
                projectRow.addView(handle, 0, LinearLayout.LayoutParams(dp(44), dp(48)))
                projectRow.setOnDragListener { view, drag ->
                    val source = drag.localState as? String
                    val valid = model.optBoolean("canReorderProjects") && source != null && source != project && (0 until groups.length()).any { groups.getJSONObject(it).optString("project") == source }
                    when (drag.action) {
                        android.view.DragEvent.ACTION_DRAG_STARTED -> valid
                        android.view.DragEvent.ACTION_DRAG_ENTERED -> { if (valid) view.alpha = 0.5f; valid }
                        android.view.DragEvent.ACTION_DRAG_EXITED, android.view.DragEvent.ACTION_DRAG_ENDED -> { view.alpha = 1f; true }
                        android.view.DragEvent.ACTION_DROP -> {
                            view.alpha = 1f
                            if (valid) event("moveProject", JSONObject().put("project", source).put("target", project).put("after", drag.y > view.height / 2f))
                            valid
                        }
                        else -> valid
                    }
                }
            }
            list.addView(projectRow)
            if (collapsed) continue
            val threads = group.getJSONArray("threads")
            for (j in 0 until threads.length()) {
                addThreadRow(threads.getJSONObject(j))
            }
            val olderRemaining = group.optInt("olderRemaining") > 0
            val olderExpanded = group.optBoolean("olderExpanded")
            if (olderRemaining || olderExpanded) list.addView(LinearLayout(host).apply {
                orientation = LinearLayout.HORIZONTAL
                if (olderRemaining) addView(button(group.getString("olderLabel")) { event("showOlder", JSONObject().put("project", project)) })
                if (olderExpanded) addView(button("Show less") { event("showLess", JSONObject().put("project", project)) })
            })
        }
    }
    private fun filter(optionsKey: String, field: String) {
        val options = model.optJSONArray(optionsKey) ?: return
        AlertDialog.Builder(host).setTitle(if (field == "workspace") "Workspace" else if (field == "project") "Project" else "Status")
            .setItems(Array(options.length()) { options.getJSONObject(it).getString("label") }) { _, index ->
                applyFilter(field, options.getJSONObject(index).getString("id"))
            }.show()
    }
    private fun applyFilter(field: String, id: String) {
        val current = JSONObject((model.optJSONObject("filters") ?: JSONObject()).toString())
        if (field != "workspace") current.remove("workspace")
        current.put(field, id); event("setFilter", current)
        if (current.optString("workspace") == "__manage_workspaces") closeDrawer()
    }
    private fun renderHeaderExtras() {
        val groups = model.optJSONArray("groups") ?: JSONArray()
        val commander = model.optJSONObject("commander") ?: (0 until groups.length()).map { groups.getJSONObject(it) }.firstOrNull { it.optString("kind") == "commander" }
        commanderTile.visibility = if (commander == null) View.GONE else View.VISIBLE
        if (commander != null) { val name = commander.optString("name").ifEmpty { commander.optString("label") }.ifEmpty { "Master Chief" }; commanderTile.text = "Master Chief"; commanderTile.contentDescription = name }
        filterChips.removeAllViews()
        val filters = model.optJSONObject("filters") ?: JSONObject()
        listOf(Triple("workspace", "workspaceOptions", "workspace"), Triple("project", "projectOptions", "project"), Triple("status", "statusOptions", "status")).forEach { (field, optionsKey, noun) ->
            val options = model.optJSONArray(optionsKey) ?: return@forEach
            if (options.length() == 0) return@forEach
            val all = options.getJSONObject(0).getString("id"); val value = filters.optString(field)
            if (value == all || value.isEmpty() || value == "__manage_workspaces") return@forEach
            val label = (0 until options.length()).map { options.getJSONObject(it) }.firstOrNull { it.getString("id") == value }?.getString("label") ?: value
            filterChips.addView(TextView(host).apply {
                text = "$label ✕"; textSize = 12f; setSingleLine(true); gravity = Gravity.CENTER; setTextColor(primaryText())
                contentDescription = "Remove $noun filter $label"; isClickable = true; isFocusable = true
                setPadding(dp(12), 0, dp(12), 0)
                background = android.graphics.drawable.InsetDrawable(android.graphics.drawable.GradientDrawable().apply { cornerRadius = 999f; setColor(subtleFill()) }, 0, dp(8), 0, dp(8))
                setOnClickListener { applyFilter(field, all) }
            }, LinearLayout.LayoutParams(-2, dp(48)).apply { marginEnd = dp(8) })
        }
        filterChipsScroll.visibility = if (filterChips.childCount == 0) View.GONE else View.VISIBLE
    }
    private fun showActions() {
        val options = mutableListOf("New thread" to "new")
        if (meta.optBoolean("canClearStatus")) options.add("Clear status" to "clear_status")
        if (meta.optBoolean("canPin")) options.add(if (meta.optBoolean("pinned")) "Unpin thread" to "unpin" else "Pin thread" to "pin")
        options.add("Start call" to "call")
        if (meta.optBoolean("stopping")) options.add("Stopping…" to "stopping")
        listOf("canStop" to ("Stop" to "stop"), "canReview" to ("Review" to "review"), "canArchive" to ("Archive" to "archive"), "canDelete" to ("Delete" to "delete")).forEach { (flag, option) -> if (meta.optBoolean(flag) && !(flag == "canStop" && meta.optBoolean("stopping"))) options.add(option) }
        AlertDialog.Builder(host).setTitle(meta.optString("project", "Thread"))
            .setItems(options.map { it.first }.toTypedArray()) { _, index ->
                val action = options[index].second
                if (action == "stopping") return@setItems
                if (action == "new") event("newThread", JSONObject().put("project", ""))
                else if (action == "delete") AlertDialog.Builder(host).setTitle("Delete thread?")
                    .setMessage("Move this thread to Deleted on your Mac? This also stops active work.")
                    .setNegativeButton("Cancel", null).setPositiveButton("Move to Deleted") { _, _ -> event("threadAction", JSONObject().put("action", action)) }.show()
                else event("threadAction", JSONObject().put("action", action))
            }.show()
    }
    private fun sendComposer(steer: Boolean = false) {
        val text = editor.text.toString()
        if (text.isBlank() && files.isEmpty()) return
        event("composerSend", JSONObject().put("steer", steer).put("text", text).put("files", JSONArray(files)))
        // Voice-originated drafts celebrate from the send button; typed sends only get the button squash.
        if (voiceOrigin) sendButton?.let { it.fxAtCenter { x, y -> confetti(x, y) }; it.confirmHaptic() }
        voiceOrigin = false
        editor.setText(""); files.clear(); renderChips()
    }
    private fun registerCamera() {
        if (cameraPicker != null) return
        cameraPicker = (host as AppCompatActivity).activityResultRegistry.register("freddai-camera", ActivityResultContracts.TakePicture()) { success ->
            val photo = cameraFile; cameraFile = null
            if (success && photo != null && photo.exists() && photo.length() > 0 && photo.length() <= 25L * 1024 * 1024 && files.size < 20 && files.sumOf { it.optLong("bytes") } + photo.length() <= 100L * 1024 * 1024) {
                files.add(JSONObject().put("path", photo.absolutePath).put("name", "Photo ${System.currentTimeMillis()}.jpg").put("mime", "image/jpeg").put("bytes", photo.length()))
                renderChips()
            } else {
                photo?.delete()
                if (success) AlertDialog.Builder(host).setMessage("The photo could not be attached. Use up to 20 files, 25 MB each and 100 MB per message.").setPositiveButton("OK", null).show()
            }
        }
    }
    private fun showAttachments() {
        val choices = mutableListOf("Photos", "Files")
        val camera = android.content.Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE).resolveActivity(host.packageManager) != null
        if (camera) choices.add("Camera")
        AlertDialog.Builder(host).setTitle("Attach").setItems(choices.toTypedArray()) { _, index ->
            when (choices[index]) {
                "Photos" -> picker().launch(arrayOf("image/*", "video/*"))
                "Files" -> picker().launch(arrayOf("*/*"))
                else -> {
                    val photo = File(attachments, "${UUID.randomUUID()}.jpg"); cameraFile = photo
                    try {
                        registerCamera()
                        cameraPicker?.launch(androidx.core.content.FileProvider.getUriForFile(host, host.packageName + ".fileprovider", photo))
                    } catch (_: Exception) {
                        photo.delete(); cameraFile = null
                        AlertDialog.Builder(host).setMessage("The camera could not be opened.").setPositiveButton("OK", null).show()
                    }
                }
            }
        }.show()
    }
    private fun renderChips() {
        chips.removeAllViews()
        files.toList().forEach { file ->
            val chip = LinearLayout(host).apply { gravity = Gravity.CENTER_VERTICAL }
            if (file.optString("mime").startsWith("image/")) {
                val image = ImageView(host).apply { scaleType = ImageView.ScaleType.CENTER_CROP; contentDescription = file.optString("name") }
                chip.addView(image, LinearLayout.LayoutParams(dp(56), dp(56)))
                Thread {
                    val path = file.optString("path")
                    val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    android.graphics.BitmapFactory.decodeFile(path, bounds)
                    var sample = 1
                    while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 336) sample *= 2
                    val bitmap = android.graphics.BitmapFactory.decodeFile(path, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
                    host.runOnUiThread { image.setImageBitmap(bitmap) }
                }.start()
            }
            chip.addView(button("${file.optString("name")} ×") {
                files.remove(file); discard(file.optString("path")); renderChips()
            }.apply { contentDescription = "Remove ${file.optString("name")}"; maxWidth = dp(200) })
            chips.addView(chip)
        }
    }
    private fun discard(path: String) {
        val file = File(path).canonicalFile
        if (file.parentFile == attachments.canonicalFile) file.delete()
    }
    @Command fun setComposerText(invoke: Invoke) = ui(invoke) {
        val args = invoke.getArgs(); editor.setText(args.optString("text")); editor.setSelection(editor.length())
        args.optJSONArray("files")?.let { next -> files.clear(); for (i in 0 until next.length()) {
            val file = next.getJSONObject(i); val path = File(file.optString("path")).canonicalFile
            if (path.parentFile == attachments.canonicalFile && path.isFile) files.add(file)
        }; renderChips() }
    }
    @Command fun haptic(invoke: Invoke) = ui(invoke) {
        val kind = invoke.getArgs().optString("kind", "selection")
        val api30 = android.os.Build.VERSION.SDK_INT >= 30
        val constant = when (kind) {
            "light" -> android.view.HapticFeedbackConstants.VIRTUAL_KEY
            "error", "warning" -> if (api30) android.view.HapticFeedbackConstants.REJECT else android.view.HapticFeedbackConstants.LONG_PRESS
            "success" -> if (api30) android.view.HapticFeedbackConstants.CONFIRM else android.view.HapticFeedbackConstants.CONTEXT_CLICK
            else -> android.view.HapticFeedbackConstants.CLOCK_TICK
        }
        (host as? android.app.Activity)?.window?.decorView?.performHapticFeedback(constant)
    }
    @Command fun setVoice(invoke: Invoke) = ui(invoke) {
        val args = invoke.getArgs(); voiceEnabled = args.optBoolean("enabled")
        if (!args.isNull("state")) voiceBusy = args.optString("state") == "transcribing"
        dashboard.setVoice(voiceEnabled); composerRecorder?.update(voiceEnabled, voiceBusy)
    }
    @Command fun appendComposerText(invoke: Invoke) = ui(invoke) {
        val current = editor.text.toString(); val add = invoke.getArgs().optString("text")
        editor.setText(if (current.isBlank()) add else current.trimEnd() + " " + add); editor.setSelection(editor.length())
        if (add.isNotBlank()) voiceOrigin = true
        if (invoke.getArgs().optBoolean("submit")) sendComposer()
    }
    @Command fun discardFiles(invoke: Invoke) = ui(invoke) {
        val paths = invoke.getArgs().getJSONArray("paths"); for (i in 0 until paths.length()) discard(paths.getString(i))
    }
    @Command fun showAndTellRecordingAvailable(invoke: Invoke) { invoke.resolve(JSObject().put("available", false)) }
    @Command fun startShowAndTellRecording(invoke: Invoke) { invoke.reject("Screen recording for show and tells isn't supported on Android") }
    @Command fun stopShowAndTellRecording(invoke: Invoke) { invoke.reject("Screen recording for show and tells isn't supported on Android") }
    @Command fun cancelShowAndTellRecording(invoke: Invoke) { invoke.reject("Screen recording for show and tells isn't supported on Android") }
    @Command fun pickShowAndTellVideo(invoke: Invoke) { invoke.reject("Screen recording for show and tells isn't supported on Android") }
    // Android dialogs and bottom sheets are separate windows above the activity, so there is nothing to lift: no-op.
    @Command fun setWebOverlay(invoke: Invoke) { invoke.resolve(JSObject()) }
    // The Boards widget snapshot is an iOS App Group feature: nothing to write on Android.
    @Command fun setWidgetBoards(invoke: Invoke) { invoke.resolve(JSObject().put("changed", false)) }
    @Command fun clearWidgetBoards(invoke: Invoke) { invoke.resolve(JSObject().put("changed", false)) }
    @Command fun setCallPresence(invoke: Invoke) { invoke.resolve() }
    @Command fun pickOption(invoke: Invoke) {
        host.runOnUiThread {
            val args = invoke.getArgs()
            var resolved = false
            val rows = LinearLayout(host).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(4), dp(16), dp(16)) }
            val scroll = ScrollView(host).apply { addView(rows) }
            val dialog = AlertDialog.Builder(host).setTitle(args.getString("title")).setView(scroll).setNegativeButton("Cancel", null).create()
            fun showOptions(options: JSONArray, title: String, back: (() -> Unit)? = null) {
                dialog.setTitle(title); rows.removeAllViews()
                if (back != null) rows.addView(Button(host).apply { text = "← Back to assistants"; setOnClickListener { back() } })
                var previousGroup = ""
                for (index in 0 until options.length()) {
                    val option = options.getJSONObject(index)
                    val group = option.optString("group")
                    if (group.isNotBlank() && group != previousGroup) {
                        rows.addView(TextView(host).apply { text = group; setPadding(dp(8), dp(16), dp(8), dp(4)); textSize = 13f })
                        previousGroup = group
                    }
                    val row = LinearLayout(host).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; minimumHeight = dp(52); setPadding(dp(8), dp(8), dp(8), dp(8)); isFocusable = true; isClickable = true; isEnabled = !option.optBoolean("disabled") }
                    if (option.optBoolean("exhausted")) { row.alpha = 0.45f; row.contentDescription = option.getString("label") + ", usage limit reached" }
                    if (option.optString("color").isNotBlank()) row.addView(TextView(host).apply { text = "●"; textSize = 20f; setPadding(0, 0, dp(12), 0); try { setTextColor(android.graphics.Color.parseColor(option.getString("color"))) } catch (_: Exception) {} })
                    row.addView(TextView(host).apply { text = option.getString("label") + (option.optString("detail").takeIf { it.isNotBlank() }?.let { "\n$it" } ?: "") + (if (option.optString("id") == args.optString("selected")) " ✓" else "") + (if (option.has("children")) " ›" else ""); textSize = 16f }, LinearLayout.LayoutParams(0, -2, 1f))
                    row.setOnClickListener {
                        val children = option.optJSONArray("children")
                        if (children != null) showOptions(children, "Choose difficulty · " + option.getString("label")) { showOptions(args.getJSONArray("options"), args.getString("title")) }
                        else { resolved = true; dialog.dismiss(); invoke.resolve(JSObject().apply { put("picked", true); put("id", option.getString("id")) }) }
                    }
                    rows.addView(row)
                }
            }
            dialog.setOnDismissListener { if (!resolved) invoke.resolve(JSObject().apply { put("picked", false) }) }
            showOptions(args.getJSONArray("options"), args.getString("title"))
            dialog.show()

        }
    }
    // Only the Rust plugin handle invokes these; no WebView command grants access.
    private var preview: PreviewDialog? = null
    @Command fun presentPreview(invoke: Invoke) {
        val args = invoke.getArgs()
        val url = args.optString("url"); val title = args.optString("title")
        val uri = android.net.Uri.parse(url)
        if (uri.scheme != "http" || uri.host !in listOf("127.0.0.1", "localhost")) { invoke.reject("Preview URL must be http on 127.0.0.1: $url"); return }
        host.runOnUiThread {
            try {
                val open = preview
                if (open != null && open.isShowing) { open.update(url, title); invoke.resolve(); return@runOnUiThread }
                lateinit var dialog: PreviewDialog
                dialog = PreviewDialog(host, url, title) {
                    if (preview === dialog) preview = null
                    trigger("previewDismissed", JSObject())
                }
                preview = dialog
                dialog.show()
                invoke.resolve()
            } catch (e: Exception) { invoke.reject("Could not present preview: ${e.message}") }
        }
    }
    @Command fun previewStatus(invoke: Invoke) {
        val args = invoke.getArgs()
        host.runOnUiThread { preview?.setStatus(args.optString("message"), args.optBoolean("error")); invoke.resolve() }
    }
    @Command fun readCredential(invoke: Invoke) {
        try { invoke.resolve(JSObject().apply { put("value", store.read() ?: JSONObject.NULL) }) }
        catch (_: Exception) { invoke.reject("Cannot read Android pairing credentials") }
    }
    @Command fun writeCredential(invoke: Invoke) {
        try { store.write(invoke.getArgs().getString("value")); invoke.resolve() }
        catch (_: Exception) { invoke.reject("Cannot save Android pairing credentials") }
    }
}
