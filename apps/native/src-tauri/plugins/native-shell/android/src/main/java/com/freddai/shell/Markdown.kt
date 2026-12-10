package com.freddai.shell

import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.BulletSpan
import android.text.style.RelativeSizeSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.text.style.URLSpan

/** Minimal dependency-free markdown to Spanned converter (headings, lists, code, inline styles). */
object Markdown {
    private val heading = Regex("^(#{1,3})\\s+(.*)$")
    private val bullet = Regex("^(\\s*)[-*+]\\s+(.*)$")
    private val ordered = Regex("^(\\s*)(\\d+)[.)]\\s+(.*)$")
    private val rule = Regex("^\\s*([-*_])(\\s*\\1){2,}\\s*$")
    private val inline = Regex(
        "\\*\\*(.+?)\\*\\*|__(.+?)__|~~(.+?)~~|`([^`]+)`|\\[([^\\]]+)]\\(([^)\\s]+)\\)" +
            "|\\*([^*\\s](?:[^*]*[^*\\s])?)\\*|(?<![\\w])_([^_\\s](?:[^_]*[^_\\s])?)_(?![\\w])",
    )
    private val headingSizes = floatArrayOf(1.25f, 1.15f, 1.05f)

    fun toSpanned(markdown: String, bulletGapPx: Int = 24): CharSequence {
        val out = SpannableStringBuilder()
        val paragraph = StringBuilder()
        var inCode = false

        fun newBlock() {
            if (out.isNotEmpty() && !out.endsWith("\n")) out.append('\n')
        }
        fun flushParagraph() {
            if (paragraph.isEmpty()) return
            newBlock()
            appendInline(out, paragraph.toString())
            out.append('\n')
            paragraph.setLength(0)
        }
        fun blankLine() {
            if (out.isNotEmpty() && !out.endsWith("\n\n")) out.append('\n')
        }

        for (line in markdown.replace("\r\n", "\n").split('\n')) {
            if (line.trimStart().startsWith("```")) {
                flushParagraph()
                inCode = !inCode
                continue
            }
            if (inCode) {
                newBlock()
                val start = out.length
                out.append(line).append('\n')
                out.setSpan(TypefaceSpan("monospace"), start, out.length - 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                continue
            }
            val h = heading.matchEntire(line)
            val b = bullet.matchEntire(line)
            val o = ordered.matchEntire(line)
            when {
                line.isBlank() -> { flushParagraph(); blankLine() }
                rule.matches(line) -> { flushParagraph(); blankLine() }
                h != null -> {
                    flushParagraph()
                    blankLine()
                    val start = out.length
                    appendInline(out, h.groupValues[2].trim())
                    val end = out.length
                    out.setSpan(StyleSpan(Typeface.BOLD), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    out.setSpan(RelativeSizeSpan(headingSizes[h.groupValues[1].length - 1]), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    out.append('\n')
                }
                b != null -> {
                    flushParagraph()
                    newBlock()
                    val start = out.length
                    out.append("  ".repeat(b.groupValues[1].length / 2))
                    appendInline(out, b.groupValues[2].trim())
                    out.append('\n')
                    out.setSpan(BulletSpan(bulletGapPx), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                o != null -> {
                    flushParagraph()
                    newBlock()
                    out.append("  ".repeat(o.groupValues[1].length / 2)).append(o.groupValues[2]).append(". ")
                    appendInline(out, o.groupValues[3].trim())
                    out.append('\n')
                }
                else -> {
                    if (paragraph.isNotEmpty()) paragraph.append(' ')
                    paragraph.append(line.trim())
                }
            }
        }
        flushParagraph()
        while (out.endsWith("\n")) out.delete(out.length - 1, out.length)
        return out
    }

    private fun SpannableStringBuilder.endsWith(s: String) = length >= s.length && substring(length - s.length) == s

    private fun appendInline(out: SpannableStringBuilder, text: String) {
        var pos = 0
        for (m in inline.findAll(text)) {
            out.append(text, pos, m.range.first)
            pos = m.range.last + 1
            val g = m.groupValues
            val start = out.length
            when {
                g[1].isNotEmpty() || g[2].isNotEmpty() -> {
                    appendInline(out, g[1].ifEmpty { g[2] })
                    out.setSpan(StyleSpan(Typeface.BOLD), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                g[3].isNotEmpty() -> {
                    appendInline(out, g[3])
                    out.setSpan(StrikethroughSpan(), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                g[4].isNotEmpty() -> {
                    out.append(g[4])
                    out.setSpan(TypefaceSpan("monospace"), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                g[5].isNotEmpty() -> {
                    appendInline(out, g[5])
                    out.setSpan(URLSpan(g[6]), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
                else -> {
                    appendInline(out, g[7].ifEmpty { g[8] })
                    out.setSpan(StyleSpan(Typeface.ITALIC), start, out.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
            }
        }
        out.append(text, pos, text.length)
    }
}
