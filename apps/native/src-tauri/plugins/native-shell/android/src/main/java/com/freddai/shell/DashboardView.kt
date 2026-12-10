package com.freddai.shell

import android.Manifest
import android.content.pm.PackageManager
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.HapticFeedbackConstants
import android.widget.*
import androidx.appcompat.app.AppCompatActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.util.UUID

/** Native dashboard controls; gestures and the recorder never wait for a WebView round trip. */
class DashboardView(private val activity: AppCompatActivity,
    private val emit: (JSONObject) -> Unit, private val error: (String) -> Unit) : FrameLayout(activity) {
    val workspace = FrameLayout(activity)
    private val openSummaries = mutableSetOf<String>()
    private val scroll = ScrollView(activity).apply { isFillViewport = true }
    private val column = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    private var renderedColumns = 1
    private var model = JSONObject()
    private var voiceReady = false
    private var active: JSONObject? = null
    private var activeButton: Button? = null
    private var awaitingTranscript = false
    // Same recording UI as the thread composer, pinned below the scroll container so cards never clip it.
    private val recordingStatus = RecordingStatusView(activity).apply { textSize = 13f; gravity = android.view.Gravity.BOTTOM or android.view.Gravity.RIGHT; setPadding(0, 0, dp(56), dp(14)); visibility = View.GONE }
    private val recordingTarget = TextView(activity).apply {
        textSize = 14f; maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; visibility = View.GONE
        setPadding(dp(14), 0, dp(14), 0); gravity = android.view.Gravity.CENTER_VERTICAL
        val dark = resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK == android.content.res.Configuration.UI_MODE_NIGHT_YES
        setTextColor(if (dark) android.graphics.Color.rgb(230, 230, 235) else android.graphics.Color.rgb(48, 48, 56))
        background = android.graphics.drawable.GradientDrawable().apply { cornerRadius = dp(22).toFloat(); setColor(if (dark) android.graphics.Color.rgb(49, 50, 57) else android.graphics.Color.rgb(250, 250, 252)) }
    }
    private val recordingCancel: Button = button("Cancel recording") { recorder.cancel() }.apply { text = "×"; visibility = View.GONE }
    private val recordingSend: Button = button("Send recording") { recorder.send() }.apply { text = "↑"; visibility = View.GONE }
    private val cancelColors = recordingCancel.textColors
    private val recorder: ComposerRecorder = ComposerRecorder(activity, Button(activity), { status ->
        val showing = status.isNotEmpty() && status != "Transcribing…"
        recordingStatus.showWaveform = showing; recordingStatus.text = status; recordingStatus.invalidate()
        val visibility = if (showing) View.VISIBLE else View.GONE
        recordingStatus.visibility = visibility; recordingCancel.visibility = visibility; recordingSend.visibility = visibility; recordingTarget.visibility = visibility
        if (status.isEmpty() && active != null) { active = null; activeButton = null; post { if (active == null) render() } }
    }, { path, _ ->
        // Send mode: the JS side transcribes and starts a new task, leaving the dashboard in place.
        active?.let { emit(action("voice", it).put("path", path).put("send", true)) } ?: lastProject?.let { emit(action("voice", it).put("path", path).put("send", true)) }
        // Voice send: confetti from where the send control was released.
        recorder.releasePoint?.let { (x, y) -> EffectsOverlay.of(activity)?.confetti(x, y); confirmHaptic() }
    }, { message -> error(message) }, { level -> recordingStatus.level = level; recordingStatus.invalidate() }, { progress ->
        val sendAmount = progress.coerceIn(0f, 1f)
        val cancelAmount = (-progress).coerceIn(0f, 1f)
        val accent = android.graphics.Color.rgb(0, 122, 255)
        recordingSend.setTextColor(androidx.core.graphics.ColorUtils.blendARGB(primaryColor, android.graphics.Color.WHITE, sendAmount))
        recordingSend.background = android.graphics.drawable.GradientDrawable().apply { cornerRadius = dp(22).toFloat(); setColor(androidx.core.graphics.ColorUtils.blendARGB(if (isDark) android.graphics.Color.rgb(49, 50, 57) else android.graphics.Color.rgb(250, 250, 252), accent, sendAmount)) }
        recordingSend.scaleX = 1 + sendAmount; recordingSend.scaleY = 1 + sendAmount
        recordingCancel.scaleX = 1 + 0.5f * cancelAmount; recordingCancel.scaleY = 1 + 0.5f * cancelAmount
        recordingCancel.setTextColor(androidx.core.graphics.ColorUtils.blendARGB(cancelColors.defaultColor, android.graphics.Color.RED, cancelAmount))
        recordingStatus.drawSendCue = false; recordingStatus.sendProgress = sendAmount; recordingStatus.invalidate()
    }, "freddai-dashboard-microphone")
    private var lastProject: JSONObject? = null
    // Top segmented control: "Master Chief" | "Overview". Pinned above the scroll container; the choice persists per device.
    private val prefs = activity.getSharedPreferences("freddai_dashboard", android.content.Context.MODE_PRIVATE)
    private var chiefView = prefs.getString(VIEW_PREF, "overview") == "chief"
    private val viewSwitch = FrameLayout(activity).apply { visibility = View.GONE; setPadding(dp(16), dp(8), dp(16), dp(8)) }
    private val switchTrack = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL; setPadding(dp(3), dp(3), dp(3), dp(3)) }
    private val chiefSegment: Button = segment("Master Chief", "chief")
    private val overviewSegment: Button = segment("Overview", "overview")
    private fun segment(label: String, value: String) = Button(activity, null, android.R.attr.borderlessButtonStyle).apply {
        text = label; isAllCaps = false; minimumHeight = 0; minHeight = 0; textSize = 14f; setPadding(dp(8), 0, dp(8), 0)
        typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
        setOnClickListener { selectView(value == "chief") }
    }
    private fun selectView(chief: Boolean) {
        if (chief == chiefView) return
        chiefView = chief; prefs.edit().putString(VIEW_PREF, if (chief) "chief" else "overview").apply()
        if (active == null) { scroll.scrollTo(0, 0); render() }
    }
    private fun styleSegments(showChief: Boolean) {
        for ((button, selected) in listOf(chiefSegment to showChief, overviewSegment to !showChief)) {
            button.isSelected = selected
            button.contentDescription = "${button.text}${if (selected) ", selected" else ""}"
            button.setTextColor(if (selected) (if (isDark) android.graphics.Color.WHITE else android.graphics.Color.rgb(28, 28, 32)) else secondaryColor)
            button.background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(8).toFloat(); setColor(if (selected) (if (isDark) android.graphics.Color.rgb(70, 71, 80) else android.graphics.Color.WHITE) else android.graphics.Color.TRANSPARENT)
                if (selected && !isDark) setStroke(dp(1).coerceAtLeast(1), 0x14000000)
            }
        }
    }
    init {
        switchTrack.background = android.graphics.drawable.GradientDrawable().apply { cornerRadius = dp(10).toFloat(); setColor(if (isDark) 0x1FFFFFFF else 0x14000000) }
        switchTrack.addView(chiefSegment, LinearLayout.LayoutParams(0, -1, 1f))
        switchTrack.addView(overviewSegment, LinearLayout.LayoutParams(0, -1, 1f).apply { marginStart = dp(2) })
        viewSwitch.addView(switchTrack, FrameLayout.LayoutParams(-1, -1))
        scroll.setOnScrollChangeListener { _, _, _, _, _ -> if (activeButton != null) positionRecordingControls() }
        recorder.sendTarget = recordingSend
        recorder.cancelTarget = recordingCancel
        clipChildren = false; clipToPadding = false
        column.setPadding(dp(16), dp(16), dp(16), dp(24))
        scroll.addView(column, FrameLayout.LayoutParams(-1, -2))
        addView(scroll, FrameLayout.LayoutParams(-1, -1).apply { topMargin = 0 })
        addView(viewSwitch, FrameLayout.LayoutParams(-1, dp(SWITCH_HEIGHT_DP), android.view.Gravity.TOP))
        addView(recordingStatus, FrameLayout.LayoutParams(dp(224), dp(48), android.view.Gravity.BOTTOM or android.view.Gravity.RIGHT))
        addView(recordingTarget, FrameLayout.LayoutParams(dp(160), dp(44), android.view.Gravity.BOTTOM or android.view.Gravity.RIGHT).apply { bottomMargin = dp(52); rightMargin = dp(64) })
        addView(recordingCancel, FrameLayout.LayoutParams(dp(44), dp(44), android.view.Gravity.BOTTOM or android.view.Gravity.RIGHT).apply { rightMargin = dp(180); bottomMargin = dp(2) })
        addView(recordingSend, FrameLayout.LayoutParams(dp(44), dp(44), android.view.Gravity.BOTTOM or android.view.Gravity.RIGHT).apply { rightMargin = dp(2); bottomMargin = dp(66) })
    }
    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()
    private companion object { const val VIEW_PREF = "mobile_view"; const val SWITCH_HEIGHT_DP = 56 }
    private val isDark get() = resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK == android.content.res.Configuration.UI_MODE_NIGHT_YES
    private val primaryColor get() = if (isDark) android.graphics.Color.rgb(240, 240, 244) else android.graphics.Color.rgb(28, 28, 32)
    private val secondaryColor get() = if (isDark) android.graphics.Color.argb(166, 235, 235, 245) else android.graphics.Color.argb(166, 60, 60, 67)
    private fun rippleBackground(): android.graphics.drawable.Drawable? {
        val v = android.util.TypedValue(); activity.theme.resolveAttribute(android.R.attr.selectableItemBackground, v, true)
        return ContextCompat.getDrawable(activity, v.resourceId)
    }
    private fun iconButton() = Button(activity, null, android.R.attr.borderlessButtonStyle).apply {
        isAllCaps = false; minWidth = 0; minimumWidth = 0; minimumHeight = dp(48); setPadding(0, 0, 0, 0); gravity = android.view.Gravity.CENTER
    }
    private fun button(label: String, action: () -> Unit) = Button(activity, null, android.R.attr.borderlessButtonStyle).apply {
        text = label; contentDescription = label; isAllCaps = false; minimumHeight = dp(48)
        setOnClickListener { action() }
    }
    fun apply(next: JSONObject) {
        model = next; awaitingTranscript = model.optBoolean("busy")
        val projects = model.optJSONArray("projects") ?: JSONArray()
        if (!model.optBoolean("connected") || active?.let { current ->
            (0 until projects.length()).none { projects.getJSONObject(it).optString("id") == current.optString("id") && projects.getJSONObject(it).optBoolean("canStart") }
        } == true) finish(true)
        if (active == null) render()
    }
    fun setVoice(enabled: Boolean) { voiceReady = enabled; recorder.update(enabled, false); if (active == null) render() }
    fun cancelRecording() = finish(true)
    fun dispose() { recorder.dispose() }
    override fun onDetachedFromWindow() {
        finish(true); risen.forEach { it.animate().cancel(); it.alpha = 1f; it.translationY = 0f }; risen = emptyList()
        super.onDetachedFromWindow()
    }
    private fun action(name: String, project: JSONObject? = null) = JSONObject().put("action", name)
        .put("project", project?.optString("id") ?: "").put("assistant", project?.optString("assistant") ?: "")
    private fun columns(): Int {
        val widthDp = width / resources.displayMetrics.density
        val landscape = resources.configuration.orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE
        return if (resources.configuration.fontScale >= 1.5f) 1 else if (widthDp >= 900 || landscape && widthDp >= 680) 3 else if (widthDp >= 680) 2 else 1
    }
    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (active == null && columns() != renderedColumns) post { if (active == null) render() }
        if (activeButton != null) post { positionRecordingControls() }
    }
    private var lastCardKey: String? = null
    private var risen: List<View> = emptyList()
    /** Cards rise 10dp and fade in, 40ms apart, when the set of projects changes (and on first content). */
    private fun riseIn(cards: List<View>, key: String) {
        if (key == lastCardKey) return
        lastCardKey = key
        if (!motionOn(activity)) return
        risen = cards
        cards.forEachIndexed { i, card ->
            card.alpha = 0f; card.translationY = dp(10).toFloat()
            card.animate().alpha(1f).translationY(0f).setStartDelay(minOf(i, 10) * 40L).setDuration(300)
                .setInterpolator(android.view.animation.DecelerateInterpolator(2f)).start()
        }
    }
    private fun render() {
        val cards = mutableListOf<View>()
        renderedColumns = columns()
        column.removeAllViews()
        (workspace.parent as? android.view.ViewGroup)?.removeView(workspace)
        // Master Chief | Overview. The switch only exists while the Mac has a Master Chief; without one the dashboard is the plain overview.
        val commander = model.optJSONObject("commander")
        val showChief = commander != null && chiefView
        viewSwitch.visibility = if (commander != null) View.VISIBLE else View.GONE
        (scroll.layoutParams as? FrameLayout.LayoutParams)?.let { lp -> val top = if (commander != null) dp(SWITCH_HEIGHT_DP) else 0; if (lp.topMargin != top) { lp.topMargin = top; scroll.layoutParams = lp } }
        styleSegments(showChief)
        val needsYou = model.optJSONArray("needsYou") ?: JSONArray()
        if (showChief) {
            // The Master Chief conversation is its own screen (action "commander"), so this view is the cluster plus a full-width entry that opens it.
            addCommanderCluster(commander!!)
            if (needsYou.length() > 0) {
                column.addView(sectionLabel("NEEDS YOU · ${needsYou.length()}").apply { contentDescription = "Needs you, ${needsYou.length()}" })
                column.addView(threadRows(needsYou, "Needs you", "waiting"))
            }
            if (model.optString("message").isNotEmpty()) column.addView(TextView(activity).apply { text = model.optString("message") })
            return
        }
        // Without a Master Chief there is no switch, so "Needs you" stays at the top of the plain dashboard.
        if (commander == null && needsYou.length() > 0) {
            column.addView(sectionLabel("NEEDS YOU · ${needsYou.length()}").apply { contentDescription = "Needs you, ${needsYou.length()}" })
            column.addView(threadRows(needsYou, "Needs you", "waiting"))
        }
        if (!model.isNull("workspace")) {
            val name = model.optString("workspace")
            column.addView(button(name) { emit(action("workspace")) }.apply {
                contentDescription = "Workspace: $name"
                isEnabled = !model.optBoolean("busy") && !awaitingTranscript
            })
        }
        column.addView(workspace, LinearLayout.LayoutParams(-1, dp(model.optInt("workspaceHeight", 240))))
        if (model.optString("message").isNotEmpty()) column.addView(TextView(activity).apply { text = model.optString("message") })
        val header = LinearLayout(activity).apply { gravity = android.view.Gravity.CENTER_VERTICAL }
        header.addView(TextView(activity).apply { text = "Your projects"; textSize = 23f }, LinearLayout.LayoutParams(0, -2, 1f))
        header.addView(iconButton().apply {
            val icon = ContextCompat.getDrawable(activity, R.drawable.ic_dashboard_view_options)?.mutate()?.apply {
                setBounds(0, 0, dp(20), dp(20)); setTint(secondaryColor)
            }
            setPadding(dp(13), 0, dp(13), 0)
            setCompoundDrawables(icon, null, null, null)
            contentDescription = "View options"
            tooltipText = contentDescription
            setOnClickListener { anchor ->
                val options = model.optJSONObject("viewOptions")
                val perProject = (options?.optInt("threadsPerProject", 3) ?: 3).coerceIn(0, 10)
                val showHidden = options?.optBoolean("showHidden", false) ?: false
                android.widget.PopupMenu(activity, anchor).apply {
                    val threads = menu.addSubMenu("Threads per project")
                    threads.setGroupCheckable(0, true, true)
                    for (n in 0..10) {
                        threads.add(0, n, n, n.toString()).apply { isCheckable = true; isChecked = n == perProject }
                            .setOnMenuItemClickListener { emit(JSONObject().put("action", "set-threads-per-project").put("value", n)); true }
                    }
                    menu.add("Show hidden projects").apply { isCheckable = true; isChecked = showHidden }
                        .setOnMenuItemClickListener { emit(JSONObject().put("action", "toggle-hidden")); true }
                    show()
                }
            }
        }, LinearLayout.LayoutParams(dp(48), dp(48)))
        val defaults = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.CENTER_VERTICAL; contentDescription = "Dashboard task agent" }
        fun picker(label: String, value: String, event: String) {
            val control = button(value) { emit(action(event)) }.apply {
                contentDescription = "$label: $value"; textSize = 12f
                minimumHeight = dp(44); minWidth = 0; minimumWidth = 0; maxWidth = dp(180)
                setPadding(dp(9), 0, dp(9), 0); setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                val chevron = ContextCompat.getDrawable(activity, android.R.drawable.arrow_down_float)?.mutate()?.apply { setBounds(0, 0, dp(12), dp(12)); setTint(secondaryColor) }
                setCompoundDrawables(null, null, chevron, null); compoundDrawablePadding = dp(6)
                background = android.graphics.drawable.InsetDrawable(android.graphics.drawable.GradientDrawable().apply {
                    cornerRadius = dp(6).toFloat(); setColor(if (isDark) android.graphics.Color.rgb(36, 36, 40) else android.graphics.Color.rgb(250, 250, 252))
                    setStroke(dp(1), android.graphics.Color.argb(50, 128, 128, 128))
                }, 0, dp(6), 0, dp(6))
                isEnabled = model.optBoolean("connected") && !model.optBoolean("busy") && !awaitingTranscript
            }
            defaults.addView(control, LinearLayout.LayoutParams(if (width / resources.displayMetrics.density >= 620) -2 else 0, dp(44), if (width / resources.displayMetrics.density >= 620) 0f else 1f).apply { leftMargin = dp(6) })
        }
        picker("Provider", model.optString("agent", "Automatic"), "agent")
        if (model.optBoolean("hasControls")) {
            picker("Difficulty", model.optString("difficulty", "Normal"), "dashboard-effort")
        }
        if (width / resources.displayMetrics.density >= 620) header.addView(defaults)
        column.addView(header)
        if (width / resources.displayMetrics.density < 620) column.addView(defaults)
        else if (!model.optBoolean("connected")) column.addView(TextView(activity).apply { text = "Queued messages will send when your Mac reconnects." })
        val projects = model.optJSONArray("projects") ?: JSONArray()
        if (projects.length() == 0) column.addView(TextView(activity).apply { text = "Your projects will appear here." })
        val groups = model.optJSONArray("projectGroups") ?: JSONArray().put(JSONObject().put("projects", JSONArray().apply { for (i in 0 until projects.length()) put(projects.getJSONObject(i).getString("id")) }))
        for (groupIndex in 0 until groups.length()) {
            val group = groups.getJSONObject(groupIndex)
            val ids = group.optJSONArray("projects") ?: JSONArray()
            val groupedProjects = (0 until ids.length()).mapNotNull { index ->
                (0 until projects.length()).map { projects.getJSONObject(it) }.firstOrNull { it.optString("id") == ids.optString(index) }
            }
            if (groupedProjects.isEmpty()) continue
            if (!group.isNull("name")) column.addView(TextView(activity).apply {
                text = group.getString("name").uppercase(); textSize = 13f; typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
                letterSpacing = 0.04f; setTextColor(secondaryColor); setPadding(0, dp(24), 0, dp(8))
                androidx.core.view.ViewCompat.setAccessibilityHeading(this, true)
            })
            var gridRow: LinearLayout? = null
            for (i in groupedProjects.indices) {
                if (i % renderedColumns == 0) {
                    gridRow = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
                    column.addView(gridRow, LinearLayout.LayoutParams(-1, -2).apply { if (i > 0) topMargin = dp(12) })
                }
                val project = groupedProjects[i]
                val card = LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL; setPadding(dp(14), dp(10), dp(14), dp(10))
                    background = android.graphics.drawable.GradientDrawable().apply {
                        cornerRadius = dp(12).toFloat(); setColor(if (isDark) 0x0AFFFFFF else 0x0A000000); setStroke(dp(1).coerceAtLeast(1), if (isDark) 0x14FFFFFF else 0x14000000)
                    }
                    // Top-aligned: the row stretches to the tallest card, but content stays at the top.
                    layoutParams = LinearLayout.LayoutParams(0, -1, 1f).apply { if (i % renderedColumns != 0) marginStart = dp(12) }
                }
                cards.add(card)
                card.setOnLongClickListener {
                    if (!model.optBoolean("connected")) return@setOnLongClickListener false
                    android.widget.PopupMenu(activity, card).apply {
                        menu.add("Manager").setOnMenuItemClickListener { emit(action("manager", project)); true }
                        menu.add(if (project.optBoolean("pinned")) "Unpin project" else "Pin project").setOnMenuItemClickListener {
                            emit(action(if (project.optBoolean("pinned")) "unpin" else "pin", project)); true
                        }
                        menu.add(if (project.optBoolean("hidden")) "Unhide project" else "Hide project").setOnMenuItemClickListener {
                            emit(action(if (project.optBoolean("hidden")) "unhide" else "hide", project)); true
                        }
                        // The synthetic Pinned group is not a workspace: no workspace actions and never send its id.
                        val pinnedGroup = group.optString("id") == "__pinned__"
                        val source = if (pinnedGroup) "" else group.optString("id")
                        if (!pinnedGroup && source.isNotEmpty()) menu.add("Remove from workspace").setOnMenuItemClickListener {
                            emit(action("remove-workspace", project).put("workspace", source)); true
                        }
                        val workspaces = model.optJSONArray("workspaces") ?: JSONArray()
                        if (!pinnedGroup && (0 until workspaces.length()).any { workspaces.getJSONObject(it).optString("id") != source }) {
                            menu.add("Move to another workspace…").setOnMenuItemClickListener {
                                emit(action("move-workspace", project).put("workspace", source)); true
                            }
                        }
                        show()
                    }; true
                }
                val enabled = model.optBoolean("connected") && project.optBoolean("canStart") && !awaitingTranscript
                // Three equal buttons (Manager, +, mic): up to 48dp each with 4dp gaps, shrinking evenly on narrow cards instead of overflowing.
                val actions = object : LinearLayout(activity) {
                    override fun onMeasure(widthSpec: Int, heightSpec: Int) =
                        super.onMeasure(MeasureSpec.makeMeasureSpec(minOf(MeasureSpec.getSize(widthSpec), dp(152)), MeasureSpec.EXACTLY), heightSpec)
                }.apply { gravity = android.view.Gravity.CENTER }
                val projectColor = runCatching { android.graphics.Color.parseColor(project.optString("color")) }.getOrNull() ?: secondaryColor
                val titleRow = LinearLayout(activity).apply {
                    gravity = android.view.Gravity.CENTER_VERTICAL; isClickable = true; minimumHeight = dp(48)
                    contentDescription = "Open ${project.getString("name")}"
                    setOnClickListener { emit(action("open", project)) }
                    setOnLongClickListener { card.performLongClick() }
                    addView(TextView(activity).apply {
                        text = project.getString("name"); textSize = 15f; typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.BOLD)
                        setTextColor(primaryColor); gravity = android.view.Gravity.CENTER_HORIZONTAL; setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
                    }, LinearLayout.LayoutParams(0, -2, 1f))
                }
                card.addView(titleRow, LinearLayout.LayoutParams(-1, -2))
                card.addView(actions, LinearLayout.LayoutParams(-1, dp(48)).apply { gravity = android.view.Gravity.CENTER_HORIZONTAL })
                val manager = iconButton().apply {
                    val icon = ContextCompat.getDrawable(activity, R.drawable.ic_dashboard_manager)?.mutate()?.apply {
                        setBounds(0, 0, dp(22), dp(22)); setTint(secondaryColor)
                    }
                    setPadding(dp(13), 0, dp(13), 0)
                    setCompoundDrawables(icon, null, null, null)
                    isEnabled = model.optBoolean("connected"); alpha = if (isEnabled) 1f else 0.4f
                    contentDescription = "Manager"
                    setOnClickListener { emit(action("manager", project)) }
                }
                // Attention dot (same orange as the dashboard's needs-you text) when this project's manager has something waiting.
                val managerHolder = FrameLayout(activity).apply { addView(manager, FrameLayout.LayoutParams(-1, -1)) }
                val managerWaiting = project.optInt("managerWaiting", 0)
                if (managerWaiting > 0) {
                    manager.contentDescription = if (managerWaiting == 1) "Manager, 1 needs you" else "Manager, $managerWaiting need you"
                    managerHolder.addView(View(activity).apply {
                        background = android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(android.graphics.Color.rgb(255, 149, 0)) }
                        isClickable = false; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    }, FrameLayout.LayoutParams(dp(9), dp(9), android.view.Gravity.CENTER).apply { marginStart = dp(22); bottomMargin = dp(20) })
                }
                actions.addView(managerHolder, LinearLayout.LayoutParams(0, dp(48), 1f))
                actions.addView(iconButton().apply {
                    text = "+"; textSize = 24f; setTextColor(secondaryColor); isEnabled = project.optBoolean("canStart"); alpha = if (isEnabled) 1f else 0.4f
                    contentDescription = "New thread in ${project.getString("name")}"
                    setOnClickListener { emit(action("new", project)) }
                }, LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginStart = dp(4) })
                val mic = iconButton().apply {
                    val icon = ContextCompat.getDrawable(activity, android.R.drawable.ic_btn_speak_now)?.mutate()?.apply {
                        setBounds(0, 0, dp(22), dp(22)); setTint(secondaryColor)
                    }
                    setPadding(dp(13), 0, dp(13), 0)
                    setCompoundDrawables(icon, null, null, null)
                    isEnabled = enabled && voiceReady; alpha = if (isEnabled) 1f else 0.4f
                    contentDescription = "Dictate task in ${project.getString("name")}. Hold and release to send. Tap to record until Send or Cancel."
                }
                // Same hold / slide-up-to-send / slide-left-to-cancel / tap-to-record gesture as the composer.
                recorder.bind(mic) { begin(project, mic) }
                actions.addView(mic, LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginStart = dp(4) }); gridRow?.addView(card)
                val recent = project.optJSONArray("recent") ?: JSONArray()
                for (t in 0 until recent.length()) {
                    val thread = recent.getJSONObject(t)
                    val status = thread.optString("status")
                    val unread = thread.optBoolean("unread")
                    val row = LinearLayout(activity).apply {
                        gravity = android.view.Gravity.CENTER_VERTICAL
                        isClickable = true; isFocusable = true; background = rippleBackground()
                        contentDescription = listOf(thread.optString("title"), threadStatusLabel(status, unread)).filter { it.isNotEmpty() }.joinToString(", ")
                        setOnClickListener { emit(action("thread", project).put("thread", thread.optString("id"))) }
                        setOnLongClickListener { card.performLongClick() }
                        pressable(0.98f)
                    }
                    row.addView(TextView(activity).apply {
                        text = thread.optString("title"); textSize = 14.5f; setTextColor(primaryColor); letterSpacing = 0f
                        setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END; gravity = android.view.Gravity.CENTER_VERTICAL
                        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    }, LinearLayout.LayoutParams(0, -1, 1f))
                    row.addView(threadStatusIndicator(activity, status, unread), LinearLayout.LayoutParams(dp(20), -1))
                    card.addView(row, LinearLayout.LayoutParams(-1, dp(36)))
                }
                if (recent.length() == 0) card.addView(TextView(activity).apply {
                    text = "No threads yet"; textSize = 14f; setTextColor(secondaryColor); alpha = 0.7f; gravity = android.view.Gravity.CENTER_VERTICAL
                }, LinearLayout.LayoutParams(-1, dp(36)))
                if (project.optBoolean("hidden")) card.addView(Button(activity).apply {
                    text = "Unhide"; isEnabled = model.optBoolean("connected")
                    setOnClickListener { emit(action("unhide", project)) }
                }, LinearLayout.LayoutParams(-1, dp(48)))
                if (i == groupedProjects.size - 1) repeat((renderedColumns - groupedProjects.size % renderedColumns) % renderedColumns) { gridRow?.addView(Space(activity), LinearLayout.LayoutParams(0, 1, 1f).apply { marginStart = dp(12) }) }
            }
        }
        model.optJSONArray("recentThreads")?.takeIf { it.length() > 0 }?.let { recent ->
            column.addView(sectionLabel("Recent").apply { contentDescription = "Recent" })
            column.addView(threadRows(recent, "Recent", "idle"))
        }
        model.optJSONObject("stats")?.let { addStats(it) }
        val summaries = model.optJSONArray("summaries") ?: JSONArray()
        if (summaries.length() > 0) column.addView(TextView(activity).apply { text = "Daily summaries"; textSize = 18f })
        for (index in 0 until summaries.length()) {
            val summary = summaries.getJSONObject(index); val date = summary.getString("date")
            val expanded = date in openSummaries || index == 0 && "closed:$date" !in openSummaries
            val row = LinearLayout(activity)
            row.addView(button("${if (expanded) "▾" else "▸"} ${summary.getString("label")}") {
                if (expanded) { openSummaries.remove(date); openSummaries.add("closed:$date") }
                else { openSummaries.add(date); openSummaries.remove("closed:$date") }
                render()
            }, LinearLayout.LayoutParams(0, -2, 1f))
            if (!summary.isNull("action")) row.addView(button(summary.getString("action")) {
                emit(JSONObject().put("action", "summary").put("project", date))
            }.apply { isEnabled = model.optBoolean("connected") && !summary.optBoolean("busy") })
            column.addView(row)
            if (expanded) column.addView(TextView(activity).apply { text = Markdown.toSpanned(summary.optString("text")); movementMethod = android.text.method.LinkMovementMethod.getInstance(); textSize = 14f })
        }

        if (model.optBoolean("schedules")) column.addView(button("Schedules") { emit(action("schedules")) })
        if (model.optBoolean("scout")) column.addView(button("Scout") { emit(action("scout")) })
        if (model.optBoolean("boards")) column.addView(button("Boards") { emit(action("boards")) })
        if (!voiceReady) column.addView(TextView(activity).apply { text = "Enable voice dictation and prepare its model on your Mac to use the microphone."; textSize = 13f })
        riseIn(cards, (0 until projects.length()).joinToString(",") { projects.getJSONObject(it).optString("id") })
    }
    private val accentColor = android.graphics.Color.rgb(0, 122, 255)
    /** Tappable thread rows shared by "Needs you" and "Recent": title, orange project name, status dot; tap opens the thread. */
    private fun threadRows(threads: JSONArray, description: String, defaultStatus: String): LinearLayout {
        val list = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; contentDescription = description }
        for (n in 0 until threads.length()) {
            val thread = threads.getJSONObject(n)
            val status = thread.optString("status", defaultStatus); val unread = thread.optBoolean("unread")
            val projectName = thread.optString("projectName")
            val row = LinearLayout(activity).apply {
                gravity = android.view.Gravity.CENTER_VERTICAL; minimumHeight = dp(48)
                isClickable = true; isFocusable = true; background = rippleBackground()
                contentDescription = listOf(thread.optString("title"), projectName, threadStatusLabel(status, unread)).filter { it.isNotEmpty() }.joinToString(", ")
                setOnClickListener { emit(JSONObject().put("action", "thread").put("project", thread.optString("project")).put("assistant", "").put("thread", thread.optString("id"))) }
                pressable(0.98f)
            }
            val texts = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
            texts.addView(TextView(activity).apply {
                text = thread.optString("title"); textSize = 14.5f; setTextColor(primaryColor); setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
            })
            if (projectName.isNotEmpty()) texts.addView(TextView(activity).apply {
                text = projectName; textSize = 12f; setTextColor(android.graphics.Color.rgb(255, 149, 0)); setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END
            })
            row.addView(texts, LinearLayout.LayoutParams(0, -2, 1f))
            row.addView(threadStatusIndicator(activity, status, unread), LinearLayout.LayoutParams(dp(20), dp(36)))
            list.addView(row, LinearLayout.LayoutParams(-1, -2))
        }
        return list
    }
    private fun sectionLabel(text: String, top: Int = 24) = TextView(activity).apply {
        this.text = text.uppercase(); textSize = 13f; typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
        letterSpacing = 0.04f; setTextColor(secondaryColor); setPadding(0, dp(top), 0, dp(8))
        androidx.core.view.ViewCompat.setAccessibilityHeading(this, true)
    }
    private fun numbers(array: JSONArray?) = (0 until (array?.length() ?: 0)).map { array!!.optDouble(it, 0.0).toFloat() }
    /** Simple bar canvas. [bars] are 0..1 heights; [alphas] optionally tints each bar with the accent. */
    private inner class BarsView(val bars: List<Float>, val alphas: List<Int>? = null, val color: Int = accentColor, val gapDp: Int = 2) : View(activity) {
        private val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG)
        override fun onDraw(canvas: android.graphics.Canvas) {
            if (bars.isEmpty()) return
            val gap = dp(gapDp).toFloat(); val bw = ((width - gap * (bars.size - 1)) / bars.size).coerceAtLeast(1f)
            bars.forEachIndexed { i, v ->
                paint.color = color; paint.alpha = alphas?.getOrNull(i) ?: 255
                val h = (v.coerceIn(0f, 1f) * height).coerceAtLeast(dp(1).toFloat())
                val x = i * (bw + gap)
                canvas.drawRoundRect(x, height - h, x + bw, height.toFloat(), bw / 4, bw / 4, paint)
            }
        }
    }
    /** Contribution-style grid: weeks are columns, days rows; level 0-4 ramps accent alpha, -1 is skipped. */
    private inner class WeeksView(val weeks: List<List<Int>>) : View(activity) {
        private val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG)
        override fun onDraw(canvas: android.graphics.Canvas) {
            if (weeks.isEmpty()) return
            val gap = dp(2).toFloat(); val cell = ((width - gap * (weeks.size - 1)) / weeks.size).coerceAtLeast(1f)
            weeks.forEachIndexed { w, days ->
                days.forEachIndexed { d, level ->
                    if (level < 0) return@forEachIndexed
                    val l = level.coerceIn(0, 4)
                    paint.color = if (l == 0) (if (isDark) android.graphics.Color.WHITE else android.graphics.Color.BLACK) else accentColor
                    paint.alpha = if (l == 0) 18 else 60 + l * 48
                    val x = w * (cell + gap); val y = d * (cell + gap)
                    canvas.drawRoundRect(x, y, x + cell, y + cell, cell / 5, cell / 5, paint)
                }
            }
        }
        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            val w = MeasureSpec.getSize(widthSpec); val gap = dp(2)
            val cell = if (weeks.isEmpty()) 0 else ((w - gap * (weeks.size - 1)) / weeks.size).coerceAtLeast(1)
            val rows = weeks.maxOfOrNull { it.size } ?: 0
            setMeasuredDimension(w, if (rows == 0) 0 else rows * cell + (rows - 1) * gap)
        }
    }
    private fun caption(text: String, color: Int = secondaryColor, size: Float = 12f) = TextView(activity).apply {
        this.text = text; textSize = size; setTextColor(color)
    }
    /** Master Chief cluster: name, live counts and a full-width button that opens the Master Chief thread. */
    private fun addCommanderCluster(commander: JSONObject) {
        val name = commander.optString("name", "Master Chief")
        val needs = commander.optInt("needsYou"); val running = commander.optInt("running"); val done = commander.optInt("doneToday")
        val connected = model.optBoolean("connected")
        val card = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL; gravity = android.view.Gravity.CENTER_HORIZONTAL; setPadding(dp(16), dp(20), dp(16), dp(16))
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(16).toFloat(); setColor(if (isDark) 0x0AFFFFFF else 0x0A000000); setStroke(dp(1).coerceAtLeast(1), if (isDark) 0x14FFFFFF else 0x14000000)
            }
        }
        card.addView(TextView(activity).apply { text = name; textSize = 22f; setTextColor(primaryColor); gravity = android.view.Gravity.CENTER; typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.BOLD)
            androidx.core.view.ViewCompat.setAccessibilityHeading(this, true) })
        val orange = android.graphics.Color.rgb(255, 149, 0)
        card.addView(TextView(activity).apply {
            text = "$needs needs you · $running running · $done done"; textSize = 14f; gravity = android.view.Gravity.CENTER
            setTextColor(if (needs > 0) orange else secondaryColor); setPadding(0, dp(6), 0, dp(14))
        })
        card.addView(Button(activity).apply {
            text = "Open $name"; isAllCaps = false; minimumHeight = dp(52); isEnabled = connected
            contentDescription = "Open $name, $needs need you, $running running"
            setOnClickListener { emit(action("commander")) }
        }, LinearLayout.LayoutParams(-1, dp(52)))
        if (!connected) card.addView(TextView(activity).apply { text = "Connect to your Mac to talk to $name."; textSize = 13f; setTextColor(secondaryColor); gravity = android.view.Gravity.CENTER; setPadding(0, dp(8), 0, 0) })
        column.addView(card, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })
    }
    /** Stats section: lives inline between the project cards and the daily summaries. */
    private fun addStats(stats: JSONObject) {
        column.addView(sectionLabel("Stats"))
        val comparison = stats.optString("comparison")
        if (comparison.isNotEmpty()) column.addView(caption(comparison).apply { setPadding(0, 0, 0, dp(8)) })
        val tiles = stats.optJSONArray("tiles") ?: JSONArray()
        var tileRow: LinearLayout? = null
        for (i in 0 until tiles.length()) {
            val tile = tiles.getJSONObject(i)
            if (i % 2 == 0) {
                tileRow = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
                column.addView(tileRow, LinearLayout.LayoutParams(-1, -2).apply { if (i > 0) topMargin = dp(12) })
            }
            val trend = tile.optString("trend", "flat")
            val deltaColor = when (trend) { "up" -> android.graphics.Color.rgb(52, 199, 89); "down" -> android.graphics.Color.rgb(255, 59, 48); else -> secondaryColor }
            val series = numbers(tile.optJSONArray("series"))
            val peak = (series.maxOrNull() ?: 0f).coerceAtLeast(0.0001f)
            val card = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL; setPadding(dp(14), dp(10), dp(14), dp(10))
                background = android.graphics.drawable.GradientDrawable().apply {
                    cornerRadius = dp(12).toFloat(); setColor(if (isDark) 0x0AFFFFFF else 0x0A000000); setStroke(dp(1).coerceAtLeast(1), if (isDark) 0x14FFFFFF else 0x14000000)
                }
                contentDescription = listOf(tile.optString("label"), tile.optString("value"), tile.optString("delta")).filter { it.isNotEmpty() }.joinToString(", ")
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            }
            card.addView(caption(tile.optString("label")).apply { setSingleLine(true); ellipsize = android.text.TextUtils.TruncateAt.END; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO })
            card.addView(TextView(activity).apply {
                text = tile.optString("value"); textSize = 22f; setTextColor(primaryColor); setSingleLine(true)
                typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            })
            if (tile.optString("delta").isNotEmpty()) card.addView(caption(tile.optString("delta"), deltaColor, 12f).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO })
            if (series.isNotEmpty()) card.addView(BarsView(series.map { it / peak }, null, deltaColor, 1).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO },
                LinearLayout.LayoutParams(-1, dp(24)).apply { topMargin = dp(6) })
            tileRow?.addView(card, LinearLayout.LayoutParams(0, -1, 1f).apply { if (i % 2 != 0) marginStart = dp(12) })
            if (i == tiles.length() - 1 && i % 2 == 0) tileRow?.addView(Space(activity), LinearLayout.LayoutParams(0, 1, 1f).apply { marginStart = dp(12) })
        }
        val grid = stats.optJSONObject("grid")
        val weeks = grid?.optJSONArray("weeks")?.let { arr -> (0 until arr.length()).map { w -> val days = arr.optJSONArray(w) ?: JSONArray(); (0 until days.length()).map { days.optInt(it, -1) } } } ?: emptyList()
        if (grid != null && weeks.isNotEmpty()) {
            column.addView(chartHeader(grid.optString("title"), grid.optString("total")))
            column.addView(WeeksView(weeks).apply { contentDescription = "${grid.optString("title")}, ${grid.optString("total")}" }, LinearLayout.LayoutParams(-1, -2))
        }
        val hours = stats.optJSONObject("hours")
        val values = numbers(hours?.optJSONArray("values"))
        if (hours != null && values.isNotEmpty()) {
            column.addView(chartHeader(hours.optString("title"), hours.optString("total")))
            val peak = hours.optDouble("peak", 0.0).toFloat().let { if (it > 0f) it else (values.maxOrNull() ?: 1f) }.coerceAtLeast(0.0001f)
            column.addView(BarsView(values.map { it / peak }, values.map { if (it >= peak) 255 else 150 }, accentColor, 2).apply {
                contentDescription = "${hours.optString("title")}, ${hours.optString("total")}"
            }, LinearLayout.LayoutParams(-1, dp(64)))
            val axis = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL; importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }
            axis.addView(caption(hours.optString("firstLabel"), size = 11f), LinearLayout.LayoutParams(0, -2, 1f))
            axis.addView(caption(hours.optString("lastLabel"), size = 11f).apply { gravity = android.view.Gravity.END }, LinearLayout.LayoutParams(0, -2, 1f))
            column.addView(axis)
        }
        val extras = stats.optJSONArray("extras") ?: JSONArray()
        for (i in 0 until extras.length()) {
            val extra = extras.getJSONObject(i)
            val row = LinearLayout(activity).apply {
                minimumHeight = dp(36); gravity = android.view.Gravity.CENTER_VERTICAL
                contentDescription = "${extra.optString("label")}, ${extra.optString("value")}"
            }
            row.addView(caption(extra.optString("label"), size = 14f).apply { importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO }, LinearLayout.LayoutParams(0, -2, 1f))
            row.addView(TextView(activity).apply { text = extra.optString("value"); textSize = 14f; setTextColor(primaryColor); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO })
            column.addView(row, LinearLayout.LayoutParams(-1, -2).apply { if (i == 0) topMargin = dp(8) })
        }
        val note = stats.optString("note")
        if (note.isNotEmpty()) {
            val failed = note.startsWith("Stats unavailable") || note.startsWith("Stats refresh failed")
            column.addView(caption(note, if (failed) android.graphics.Color.rgb(255, 59, 48) else secondaryColor).apply { setPadding(0, dp(8), 0, 0) })
        }
    }
    private fun chartHeader(title: String, total: String) = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(16), 0, dp(6)); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        addView(caption(title, size = 13f), LinearLayout.LayoutParams(0, -2, 1f))
        addView(TextView(activity).apply { text = total; textSize = 13f; setTextColor(primaryColor) })
    }
    private fun positionRecordingControls() {
        val anchor = activeButton ?: return
        val location = IntArray(2); val origin = IntArray(2)
        anchor.getLocationInWindow(location); getLocationInWindow(origin)
        val capsuleWidth = minOf(dp(224), width)
        val right = (location[0] - origin[0] + anchor.width / 2 + dp(24)).coerceIn(capsuleWidth, width)
        val above = location[1] - origin[1] - dp(8)
        val bottom = (if (above >= dp(132)) above else location[1] - origin[1] + anchor.height + dp(140)).coerceIn(minOf(dp(132), height), height)
        fun place(view: View, w: Int, h: Int, x: Int, y: Int) {
            view.layoutParams = FrameLayout.LayoutParams(w, h, android.view.Gravity.TOP or android.view.Gravity.LEFT).apply {
                leftMargin = x; topMargin = y
            }
        }
        place(recordingStatus, capsuleWidth, dp(48), right - capsuleWidth, bottom - dp(48))
        place(recordingCancel, dp(44), dp(44), right - capsuleWidth, bottom - dp(46))
        place(recordingSend, dp(44), dp(44), right - dp(46), bottom - dp(112))
        place(recordingTarget, minOf(dp(160), capsuleWidth - dp(48)), dp(44), right - capsuleWidth, bottom - dp(96))
    }
    private fun begin(project: JSONObject, button: Button) {
        active = project; lastProject = project; activeButton = button
        positionRecordingControls()
        recordingTarget.text = "To ${project.optString("name")}"
        recordingTarget.contentDescription = "Recording to ${project.optString("name")}"
        fun disableOthers(view: View) {
            if (view is Button && view !== button) view.isEnabled = false
            if (view is android.view.ViewGroup) for (i in 0 until view.childCount) disableOthers(view.getChildAt(i))
        }
        disableOthers(column)
    }
    private fun finish(cancel: Boolean) { if (cancel) recorder.cancel() else recorder.send() }
}
