package com.dotrino.passmanager

import android.app.Dialog
import android.text.TextUtils
import android.text.format.DateUtils
import android.view.Gravity
import android.view.ViewGroup
import android.widget.LinearLayout
import com.dotrino.passmanager.core.Generated

/** A list to pick ONE from: the current one is marked, and picking closes it. */
fun MainActivity.pickSheet(title: String, options: List<Pair<String, String>>, current: String, tag: String, onPick: (String) -> Unit) {
    val (dialog, body) = sheet(title)
    for ((value, text) in options) {
        val on = value == current
        body.add(label(text, 16f, col(if (on) R.color.m_on_accent else R.color.m_text), bold = on).apply {
            this.tag = "$tag:$value"; isSelected = on
            background = rounded(col(if (on) R.color.m_accent else R.color.m_card2), px(16))
            setPadding(px(16), px(12), px(16), px(12))
            setOnClickListener { dialog.dismiss(); onPick(value) }
        }, top = 8)
    }
    dialog.show()
}

/**
 * THE GENERATOR ON ITS OWN, and what was generated since the app opened (DISENO §4.1.2): for the
 * password that belongs to no entry yet. Covered except the one just made.
 */
class GeneratedSheet(private val act: MainActivity) {
    private val revealed = HashSet<String>()
    private lateinit var body: LinearLayout
    private var dialog: Dialog? = null

    fun open() {
        val (d, b) = act.sheet(t("gen.title"))
        dialog = d; body = b
        d.window?.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
        render()
        d.show()
    }

    private fun render() {
        body.removeAllViews()
        body.add(act.pill(t("gen.new"), filled = true) { revealed.add(Generated.new().id); render() }.apply { tag = "gen-new" }, top = 4)
        val items = Generated.list()
        for (g in items) body.add(row(g), top = 14)
        if (items.isNotEmpty()) body.add(act.label(t("gen.hint"), 13f, act.col(R.color.m_muted)).apply { tag = "gen-hint" }, top = 16)
    }

    private fun row(g: Generated.Item) = LinearLayout(act).apply {
        orientation = LinearLayout.VERTICAL; tag = "gen:" + g.id
        val shown = g.id in revealed
        add(act.label(if (shown) g.value else t("detail.hidden"), 16f).apply { tag = "gen-value"; typeface = android.graphics.Typeface.MONOSPACE; setTextIsSelectable(shown) })
        addView(LinearLayout(act).apply {
            gravity = Gravity.CENTER_VERTICAL
            val time = DateUtils.formatDateTime(act, g.ts, DateUtils.FORMAT_SHOW_TIME)
            addView(act.label(g.site.ifEmpty { t("gen.noSite") } + " · " + time, 13f, act.col(R.color.m_muted)).apply {
                isSingleLine = true; ellipsize = TextUtils.TruncateAt.END
            }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            addView(action(t(if (shown) "hide" else "show"), "gen-show") { if (!revealed.remove(g.id)) revealed.add(g.id); render() })
            addView(action(t("copy"), "gen-copy") { act.copy(g.value, t("field.secret")) })
            addView(action(t("gen.forget"), "gen-forget") { Generated.forget(g.id); revealed.remove(g.id); render() })
        })
    }

    private fun action(text: String, tag: String, onClick: () -> Unit) = act.label(text, 13f, act.col(R.color.m_accent), bold = true).apply {
        this.tag = tag; setPadding(act.px(10), act.px(8), act.px(4), act.px(8)); setOnClickListener { onClick() }
    }
}
