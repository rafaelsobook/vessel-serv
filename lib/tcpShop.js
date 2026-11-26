// THE MARKET'S LINE TO TCP. A Legendary tome is a copy from tcp's limited pool (tcp/recources/tomeSupply.ts),
// so the REST server never keeps a count of its own - it asks tcp, with the shared admin key, and tcp
// answers (tcp/recources/shopBridge.ts). If tcp can't be reached nothing Legendary is sold or charged for.

const ADMIN_KEY = process.env.ADMIN_KEY || "rafadmin"
const TCP_URL = (process.env.TCP_URL || (process.env.RENDER ? "https://vessel-tcp.onrender.com" : "http://localhost:3000")).replace(/\/+$/, "")
// a cold free-tier host can take a while to wake - enough for the player to wait, not for ever
const TIMEOUT_MS = 20000

async function call(path, body, timeoutMs = TIMEOUT_MS){
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const res = await fetch(`${TCP_URL}/internal/shop${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
            body: JSON.stringify(body),
            signal: controller.signal,
        })
        const json = await res.json().catch(() => null)
        if(!res.ok) throw new Error(json?.error ?? json?.reason ?? `tcp answered ${res.status}`)
        return json
    } finally {
        clearTimeout(timer)
    }
}

// the shelf asks often - a few seconds of memory spares tcp
let cache = { at: 0, key: "", value: null }

/** { skillName: copiesLeft } for the limited skills asked about; null when tcp can't say (down, or its count isn't loaded).
 *  fresh: skip the few seconds of memory - a purchase must never go by a stale count. */
async function legendaryLeft(skills, { fresh = false } = {}){
    const key = [...skills].sort().join(",")
    if(!fresh && cache.key === key && Date.now() - cache.at < 5000) return cache.value
    let value = null
    try { value = (await call("/left", { skills }, 10000))?.left ?? null } catch(error){ console.warn("[shop] tcp couldn't say what's left:", error.message) }
    cache = { at: Date.now(), key, value }
    return value
}
const forgetLeft = () => { cache = { at: 0, key: "", value: null } }

/** Takes one copy for an order. { ok, reason } - reason "soldout" | "busy" | "unreachable". */
async function sellCopy(skill, orderId){
    forgetLeft()
    try { return await call("/sell", { skill, orderId }) } catch(error){ console.warn("[shop] tcp couldn't sell a copy:", error.message); return { ok: false, reason: "unreachable" } }
}
/** Gives the copy back (the order failed after it was taken). Resolves false if tcp couldn't be reached - the caller retries. */
async function releaseCopy(skill, orderId){
    forgetLeft()
    try { return !!(await call("/release", { skill, orderId }))?.ok } catch(error){ console.warn("[shop] tcp couldn't take a copy back:", error.message); return false }
}

module.exports = { legendaryLeft, sellCopy, releaseCopy, TCP_URL }
