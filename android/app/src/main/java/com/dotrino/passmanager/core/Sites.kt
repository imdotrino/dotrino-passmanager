package com.dotrino.passmanager.core

import java.net.IDN
import java.net.URL

/** Where an entry works, as the extension's manager writes and filters it (DISENO §4.3). */
object Sites {
    /** The filter of the entries that carry no site at all. */
    const val ANYWHERE = "*"
    private val HOST = Regex("[a-z0-9._-]+|\\[[0-9a-f:.]+]")

    /**
     * A site typed by hand, as the vault keeps it — the extension's `normalizarSitio`. A whole
     * address may be pasted and its host stays; a leading `*.` is kept; a host without a dot
     * (`localhost`, the `nas` at home) is a site too. Empty = there is no host in it.
     */
    fun normalize(text: String): String {
        var s = text.trim().lowercase()
        if (s.isEmpty()) return ""
        val wildcard = s.startsWith("*.")
        if (wildcard) s = s.drop(2)
        if ("://" !in s) s = "https://$s"
        val host = try {
            val u = URL(s)
            if (u.protocol != "https" && u.protocol != "http") return ""
            IDN.toASCII(u.host).lowercase().removeSuffix(".")
        } catch (_: Exception) { return "" }   // not an address: the form says so
        if (!HOST.matches(host)) return ""
        return if (wildcard) "*.$host" else host
    }

    /** In which sites there is something and how many in each; `null` = the entries without a site, last. */
    fun count(views: List<View>): List<Pair<String?, Int>> {
        val named = views.flatMap { it.sites }.groupingBy { it }.eachCount().toList().sortedBy { it.first }
        val anywhere = views.count { it.sites.isEmpty() }
        return named + (if (anywhere > 0) listOf(null to anywhere) else emptyList())
    }

    /** What is FILED under [only], not what would work there: the number on the button and the list agree. */
    fun filter(views: List<View>, only: String?): List<View> = when (only) {
        null -> views
        ANYWHERE -> views.filter { it.sites.isEmpty() }
        else -> views.filter { only in it.sites }
    }
}
