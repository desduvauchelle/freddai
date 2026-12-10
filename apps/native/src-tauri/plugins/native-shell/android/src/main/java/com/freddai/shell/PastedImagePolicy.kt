package com.freddai.shell

// Pure decisions for images pasted into the composer. No Android types so they stay unit-testable.
internal object PastedImagePolicy {
    /** Formats the Mac side recognises as images; anything else is re-encoded before attaching. */
    private val passthrough = mapOf(
        "image/png" to "png", "image/jpeg" to "jpg", "image/gif" to "gif", "image/webp" to "webp",
    )
    private val extensions = mapOf(
        "image/png" to listOf("png"), "image/jpeg" to listOf("jpg", "jpeg", "jpe"), "image/gif" to listOf("gif"),
        "image/webp" to listOf("webp"), "image/heic" to listOf("heic"), "image/heif" to listOf("heif", "heic"),
        "image/bmp" to listOf("bmp"), "image/x-ms-bmp" to listOf("bmp"), "image/avif" to listOf("avif"),
        "image/tiff" to listOf("tif", "tiff"), "image/svg+xml" to listOf("svg"),
    )

    fun normalizeMime(mime: String?): String? = mime?.substringBefore(';')?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
    fun isImageMime(mime: String?) = normalizeMime(mime)?.startsWith("image/") == true
    fun needsReencode(mime: String) = normalizeMime(mime) !in passthrough

    /** Text that is only a single http(s)/content URL does not count as real text. */
    fun isSingleUrl(text: CharSequence?): Boolean {
        val t = text?.toString()?.trim() ?: return false
        if (t.isEmpty() || t.any { it.isWhitespace() }) return false
        val lower = t.lowercase()
        return lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("content://")
    }

    fun hasRealText(text: CharSequence?) = !text.isNullOrBlank() && !isSingleUrl(text)

    /** An item is attached only when it has a URI of an image type and no real text beside it. */
    fun shouldAttach(hasUri: Boolean, mime: String?, text: CharSequence?) = hasUri && isImageMime(mime) && !hasRealText(text)

    fun extensionFor(mime: String): String = passthrough[normalizeMime(mime)] ?: normalizeMime(mime)?.substringAfter('/')?.substringBefore('+')?.takeIf { it.isNotEmpty() && it.all(Char::isLetterOrDigit) } ?: "png"

    /** Name for the attachment, with an extension that matches [mime]. [taken] holds names already in use. */
    fun name(displayName: String?, mime: String, taken: Collection<String>): String {
        val ext = extensionFor(mime)
        val allowed = extensions[normalizeMime(mime)] ?: listOf(ext)
        val given = displayName?.trim().orEmpty()
        val dot = given.lastIndexOf('.')
        if (dot > 0 && dot < given.length - 1 && given.substring(dot + 1).lowercase() in allowed) return given
        if (given.isNotEmpty() && dot < 0 && given.length > 1 && given.any(Char::isLetter)) {
            // Meaningful name without an extension: keep it, add the right extension.
            val candidate = "$given.$ext"
            if (candidate !in taken) return candidate
        }
        var n = 1
        while (true) {
            val candidate = if (n == 1) "Pasted image.$ext" else "Pasted image $n.$ext"
            if (candidate !in taken) return candidate
            n++
        }
    }
}
