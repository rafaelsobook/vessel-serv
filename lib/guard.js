const crypto = require("crypto")
const jwt = require("jsonwebtoken")
require("dotenv").config()

// What the routes share to keep the server honest:
//   adminAuth      the tcp master control's key in x-admin-key (tcp is the only caller)
//   userAuth       a player's login token in `authori: Bearer <token>` - req.userId
//   rateLimit      a few tries per address (or per account) per window, in memory
//   clientIp       the real address behind Render's proxy
//   publicUser     an account as it may be sent back - never the password hash

// ── the client's address ─────────────────────────────────────────────────────
// Cloudflare (in front of Render) sets cf-connecting-ip / true-client-ip itself, over
// anything a client sent. Without them: a proxy APPENDS the address it saw to
// x-forwarded-for, so the last entry is the one a client can't have written - the
// first one is whatever the client claimed, and trusting it would let one address
// pose as a thousand and walk past every lockout below
function clientIp(req){
    const edge = req.headers["cf-connecting-ip"] ?? req.headers["true-client-ip"]
    if(typeof edge === "string" && edge.trim()) return edge.trim()
    const forwarded = req.headers["x-forwarded-for"]
    const last = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "").split(",").pop()?.trim()
    return last || req.socket?.remoteAddress || "unknown"
}

// ── a few tries per window ───────────────────────────────────────────────────
// keyOf(req) picks what's counted (an address by default). Answers like the rest of
// this server does - a 200 with a short string - plus a 429 status for anything that reads it.
function rateLimit({ windowMs, max, keyOf = clientIp, answer = "toomany" }){
    const hits = new Map()
    setInterval(() => {
        const cutoff = Date.now() - windowMs
        hits.forEach((list, key) => {
            const kept = list.filter(t => t > cutoff)
            if(kept.length) hits.set(key, kept)
            else hits.delete(key)
        })
    }, windowMs).unref()
    const limiter = (req, res, next) => {
        const key = keyOf(req)
        const cutoff = Date.now() - windowMs
        const list = (hits.get(key) ?? []).filter(t => t > cutoff)
        if(list.length >= max) return res.status(429).json(answer)
        list.push(Date.now())
        hits.set(key, list)
        next()
    }
    // a success can wipe the count (a right password after a typo)
    limiter.reset = req => hits.delete(keyOf(req))
    return limiter
}

// ── the admin key ────────────────────────────────────────────────────────────
// "rafadmin" unless ADMIN_KEY is set on the host (the user's choice for now)
const ADMIN_KEY = process.env.ADMIN_KEY || "rafadmin"
const digest = text => crypto.createHash("sha256").update(String(text)).digest()
const KEY_DIGEST = digest(ADMIN_KEY)
const MAX_FAILURES = 5
const LOCK_MS = 10 * 60 * 1000
const failures = new Map()

// compared as fixed-length digests in constant time; a few wrong guesses lock the address out
function adminAuth(req, res, next){
    const ip = clientIp(req)
    const entry = failures.get(ip) ?? { count: 0, lockedUntil: 0 }
    if(entry.lockedUntil > Date.now()) return res.status(429).json({ error: "too many wrong keys - try again later" })

    const given = req.headers["x-admin-key"]
    if(typeof given === "string" && given.length <= 200 && crypto.timingSafeEqual(digest(given), KEY_DIGEST)){
        failures.delete(ip)
        return next()
    }
    if(entry.lockedUntil) { entry.count = 0; entry.lockedUntil = 0 }
    entry.count++
    if(entry.count >= MAX_FAILURES) entry.lockedUntil = Date.now() + LOCK_MS
    failures.set(ip, entry)
    return res.status(401).json({ error: "denied" })
}

// ── a player's token ─────────────────────────────────────────────────────────
// the user id inside a login token, or null
function userIdOf(token){
    if(typeof token !== "string" || !token) return null
    try {
        const decoded = jwt.verify(token, process.env.JWT_SEC)
        return decoded?.id ? String(decoded.id) : null
    } catch {
        return null
    }
}
const tokenOf = req => String(req.headers.authori ?? "").split(" ")[1]

// the older routes answered a bad token with a 200 and "tokenfailed" - kept, the client reads it
function userAuth(req, res, next){
    const id = userIdOf(tokenOf(req))
    if(!id) return res.json("tokenfailed")
    req.userId = id
    next()
}

// what a client may see of an account
function publicUser(user){
    if(!user) return null
    return { _id: user._id, username: user.username, isGuest: !!user.isGuest, isAdmin: !!user.isAdmin, createdAt: user.createdAt }
}

module.exports = { clientIp, rateLimit, adminAuth, userAuth, userIdOf, tokenOf, publicUser }
