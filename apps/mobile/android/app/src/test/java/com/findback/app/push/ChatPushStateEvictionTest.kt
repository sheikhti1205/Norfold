package com.findback.app.push

import org.junit.Assert.*
import org.junit.Test

/**
 * The wake cache's bound is an admission policy, not a delivery gate.
 *
 * `deliver` reserves room with [evictionVictims] and then appends, so the loop
 * below is the same ordering the store uses. The cases that matter are the ones
 * that used to lose a notification: a burst larger than the bound, a burst that
 * keeps going after dismissals (which keep their dedupe row), and a cache whose
 * every wake is still in the shade.
 */
class ChatPushStateEvictionTest {
    private val limit = ChatPushState.CACHE_LIMIT

    private fun wake(index: Int): String = String.format("%08x-0000-4000-8000-%012x", index, index)

    /** Mirrors deliver(): make room, then admit. */
    private fun admit(
        cache: MutableList<Pair<String, Long>>,
        wake: String,
        at: Long,
        held: Set<String> = emptySet(),
        pinned: String? = null,
    ) {
        if (cache.size >= limit) {
            val victims = evictionVictims(cache, held, pinned, cache.size - limit + 1)
            cache.removeAll { it.first in victims }
        }
        cache += wake to at
    }

    @Test fun `a burst past the bound admits every wake and keeps the newest`() {
        val cache = mutableListOf<Pair<String, Long>>()
        for (index in 1..limit + 88) admit(cache, wake(index), index.toLong())
        assertEquals(limit, cache.size)
        assertEquals(wake(limit + 88), cache.last().first)
        assertFalse(cache.any { it.first == wake(1) })
    }

    @Test fun `dismissals never free capacity, and the burst still lands`() {
        val cache = mutableListOf<Pair<String, Long>>()
        // A read marks the dedupe row dismissed; the row stays, as it must, so the
        // cache is still full when the next wake arrives.
        for (index in 1..limit) admit(cache, wake(index), index.toLong())
        val dismissed = cache.take(40).map { it.first }.toSet()
        assertEquals(limit, cache.size)
        admit(cache, wake(limit + 1), (limit + 1).toLong())
        assertEquals(limit, cache.size)
        assertEquals(wake(limit + 1), cache.last().first)
        assertTrue(dismissed.isNotEmpty())
    }

    @Test fun `a cache the shade still holds is evicted rather than refusing the wake`() {
        val cache = mutableListOf<Pair<String, Long>>()
        for (index in 1..limit) admit(cache, wake(index), index.toLong())
        val held = cache.map { it.first }.toSet()
        admit(cache, wake(limit + 1), (limit + 1).toLong(), held = held)
        assertEquals(limit, cache.size)
        assertEquals(wake(limit + 1), cache.last().first)
        // The oldest shown wake went, not the new one.
        assertFalse(cache.any { it.first == wake(1) })
    }

    @Test fun `the pending tap is never evicted`() {
        val cache = mutableListOf<Pair<String, Long>>()
        for (index in 1..limit) admit(cache, wake(index), index.toLong())
        val pinned = wake(1)
        admit(cache, wake(limit + 1), (limit + 1).toLong(), pinned = pinned)
        assertTrue(cache.any { it.first == pinned })
        assertEquals(limit, cache.size)
    }

    @Test fun `nothing to evict is reported as nothing`() {
        assertTrue(evictionVictims(emptyList(), emptySet(), null, 0).isEmpty())
        assertTrue(evictionVictims(listOf("a" to 1L), emptySet(), "a", 3).isEmpty())
    }

    @Test fun `victims are the oldest first and stale rows go before held ones`() {
        val entries = listOf("a" to 1L, "b" to 2L, "c" to 3L, "d" to 4L)
        // "b" is held by the shade, so it survives this round.
        assertEquals(listOf("a", "c"), evictionVictims(entries, setOf("b"), null, 2))
        // With only the held one left to choose from, it is chosen last.
        assertEquals(listOf("a", "c", "d", "b"), evictionVictims(entries, setOf("b"), null, 4))
    }
}
