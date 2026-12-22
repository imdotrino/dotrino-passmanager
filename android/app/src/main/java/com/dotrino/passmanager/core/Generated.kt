package com.dotrino.passmanager.core

import java.util.UUID

/**
 * The passwords generated since the app started (DISENO §4.1.2): a sign-up that fails takes the
 * form with it, and the password just used would be nowhere. Generating and noting it down is
 * ONE step, so none can be shown without being here. Only in memory, never on disk; noting is
 * not saving — nothing enters the vault by itself.
 */
object Generated {
    const val MAX = 30

    data class Item(val id: String, val value: String, val site: String, val ts: Long)

    private val items = ArrayList<Item>()   // newest first

    @Synchronized fun new(site: String = "", now: Long = System.currentTimeMillis()): Item {
        val item = Item(UUID.randomUUID().toString(), Generate.password(), site, now)
        items.add(0, item)
        while (items.size > MAX) items.removeAt(items.size - 1)
        return item
    }

    @Synchronized fun list(): List<Item> = items.toList()
    @Synchronized fun forget(id: String) { items.removeAll { it.id == id } }
    @Synchronized fun clear() = items.clear()
}
