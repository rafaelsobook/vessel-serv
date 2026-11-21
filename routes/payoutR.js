const router = require("express").Router()

const Users = require("../models/userM.js")
const Character = require("../models/charDetM.js")
const Withdrawal = require("../models/withdrawalM.js")
const { userAuth, rateLimit, clientIp } = require("../lib/guard.js")
const { MIN_WITHDRAW_CENTS, CURRENCY, walletView, hold, settleRejected } = require("../lib/wallet.js")
const discord = require("../lib/discord.js")

// VESSELPAY FOR PLAYERS - the wallet card (client/src/payouts/walletUi.js) reads
// /me and asks for a withdrawal with /request. A withdrawal needs ALL of:
//   - a real account, not a guest one (a guest saves its hero with a username first)
//   - the account at least MIN_ACCOUNT_AGE_HOURS old
//   - membership of our Discord (checked with Discord itself when it's set up,
//     lib/discord.js; until then a typed username the admin checks)
//   - at least CA$10.00, none of it frozen, no other request still waiting
// The whole balance goes into `held` at once; an admin pays it through PayPal by
// hand and marks it (tcp's master control -> Payouts).

const MIN_ACCOUNT_AGE_HOURS = 48
const REQUESTS_SHOWN = 10

const requestLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, keyOf: req => `u:${req.userId}` })
const discordLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 10, keyOf: req => `u:${req.userId}` })

// ── what's checked ───────────────────────────────────────────────────────────
const EMAIL = /^[^\s@<>()",;]{1,64}@[^\s@<>()",;]{1,253}\.[a-z]{2,24}$/i
const NAME = /^[\p{L}][\p{L}\p{M} .'\-]{1,79}$/u
const DISCORD_NAME = /^[a-z0-9_.]{2,32}$/

function cleanPaypal(method, value){
    if(typeof value !== "string") return null
    if(method === "email"){
        const email = value.trim().toLowerCase()
        return email.length <= 254 && EMAIL.test(email) ? email : null
    }
    if(method === "phone"){
        const phone = value.replace(/[\s().-]/g, "")
        return /^\+?[0-9]{7,15}$/.test(phone) ? phone : null
    }
    return null
}
// what the player's own card shows of where the money went
function maskPaypal(method, value){
    if(method === "email"){
        const [name, domain] = String(value).split("@")
        return `${name.slice(0, 2)}${"*".repeat(Math.max(1, name.length - 2))}@${domain}`
    }
    return `${"*".repeat(Math.max(0, String(value).length - 4))}${String(value).slice(-4)}`
}

async function standing(user){
    const wallet = walletView(user.wallet)
    const now = Date.now()
    const ageHours = (now - new Date(user.createdAt ?? now).getTime()) / 3600000
    const pending = await Withdrawal.exists({ owner: String(user._id), status: "pending" })
    const d = discord.discordStatus(user.discord, now)
    // once Discord sign-in is set up, a typed username doesn't count any more
    const discordOk = discord.oauthReady() ? d.ok && d.method === "oauth" : d.ok
    const checks = {
        account: { ok: !user.isGuest, guest: !!user.isGuest },
        age: { ok: ageHours >= MIN_ACCOUNT_AGE_HOURS, hours: Math.floor(ageHours), needHours: MIN_ACCOUNT_AGE_HOURS },
        discord: { ...d, ok: discordOk },
        balance: { ok: wallet.cents >= MIN_WITHDRAW_CENTS, cents: wallet.cents, needCents: MIN_WITHDRAW_CENTS },
        pending: { ok: !pending },
        frozen: { ok: !user.security?.frozen },
    }
    return { wallet, checks, eligible: Object.values(checks).every(check => check.ok) }
}

const requestView = w => ({
    _id: w._id, amountCents: w.amountCents, currency: w.currency, status: w.status,
    method: w.method, paypal: maskPaypal(w.method, w.paypal), refunded: w.refunded,
    reason: w.reason, createdAt: w.createdAt, decidedAt: w.decidedAt,
})

// ── the wallet card ──────────────────────────────────────────────────────────
router.get("/me", userAuth, async (req, res) => {
    try {
        const user = await Users.findById(req.userId).lean()
        if(!user) return res.json("notfound")
        if(user.security?.banned) return res.json({ banned: true, reason: user.security.bannedReason || "" })
        const { wallet, checks, eligible } = await standing(user)
        const requests = await Withdrawal.find({ owner: req.userId }).sort({ createdAt: -1 }).limit(REQUESTS_SHOWN).lean()
        res.json({
            wallet, checks, eligible,
            currency: CURRENCY, minWithdrawCents: MIN_WITHDRAW_CENTS,
            discord: { oauth: discord.oauthReady(), invite: discord.INVITE_URL },
            frozenReason: user.security?.frozen ? user.security.frozenReason || "" : "",
            // Registered Player (asked for through tcp, granted on its admin page)
            registration: { status: user.registration?.status || "none", playerId: user.registration?.playerId || null },
            requests: requests.map(requestView),
        })
    } catch (error) {
        console.error("[payouts/me]", error?.message ?? error)
        res.json({ error: "server" })
    }
})

// ── asking for the money ─────────────────────────────────────────────────────
// body { method: "email" | "phone", paypal, paypalName, confirm: true }
router.post("/request", userAuth, requestLimit, async (req, res) => {
    try {
        const { method, paypal, paypalName, confirm } = req.body ?? {}
        if(confirm !== true) return res.json({ ok: false, error: "Please confirm the details are right." })
        const where = cleanPaypal(method, paypal)
        if(!where) return res.json({ ok: false, error: method === "phone" ? "That doesn't look like a phone number." : "That doesn't look like an email address." })
        const name = typeof paypalName === "string" ? paypalName.trim().replace(/\s+/g, " ") : ""
        if(!NAME.test(name)) return res.json({ ok: false, error: "Enter the full name on your PayPal account." })

        const user = await Users.findById(req.userId).lean()
        if(!user) return res.json({ ok: false, error: "No account." })
        if(user.security?.banned) return res.json({ ok: false, error: "This account is banned." })
        const { checks, eligible } = await standing(user)
        if(!eligible){
            const why = !checks.account.ok ? "Guest accounts can't withdraw - save your hero with a username and password first."
                : !checks.frozen.ok ? "Withdrawals are on hold for this account - contact us on Discord."
                : !checks.pending.ok ? "You already have a withdrawal waiting."
                : !checks.discord.ok ? "Join our Discord and verify it first."
                : !checks.age.ok ? `Your account needs to be ${checks.age.needHours} hours old.`
                : `You need at least CA$${(MIN_WITHDRAW_CENTS / 100).toFixed(2)}.`
            return res.json({ ok: false, error: why, checks })
        }

        const amount = await hold(req.userId)
        if(!amount) return res.json({ ok: false, error: "Your balance changed - try again." })

        const character = await Character.findOne({ owner: req.userId }, { name: 1 }).lean()
        try {
            const request = await Withdrawal.create({
                owner: req.userId,
                characterId: character ? String(character._id) : "",
                characterName: character?.name ?? "",
                username: user.username,
                amountCents: amount,
                currency: CURRENCY,
                method,
                paypal: where,
                paypalName: name,
                discord: user.discord ?? null,
                ip: clientIp(req),
                accountCreatedAt: user.createdAt ?? null,
                wasGuest: !!user.isGuest,
                walletAtRequest: walletView(user.wallet),
                flagsAtRequest: (user.security?.flags ?? []).slice(-20),
            })
            res.json({ ok: true, request: requestView(request) })
        } catch (error) {
            // the record didn't save - give the money back rather than leave it held
            await settleRejected(req.userId, amount, true)
            throw error
        }
    } catch (error) {
        console.error("[payouts/request]", error?.message ?? error)
        res.json({ ok: false, error: "Something went wrong - nothing was taken. Try again." })
    }
})

// ── Discord ──────────────────────────────────────────────────────────────────
// where to sign in to Discord - or { manual: true } when that isn't set up yet
router.post("/discord/start", userAuth, discordLimit, async (req, res) => {
    if(!discord.oauthReady()) return res.json({ manual: true, invite: discord.INVITE_URL })
    res.json({ url: discord.startUrl(req.userId), invite: discord.INVITE_URL })
})

// Discord sends the player's browser back here - a small page that says how it went
router.get("/discord/callback", async (req, res) => {
    const page = (title, text, ok) => {
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'")
        res.setHeader("X-Frame-Options", "DENY")
        const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
        res.send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1420;color:#e8ecf3;font:16px system-ui,sans-serif}
.c{max-width:420px;padding:28px;border-radius:18px;background:#171e2e;box-shadow:0 20px 50px rgba(0,0,0,.4);text-align:center}
h1{margin:0 0 10px;font-size:22px;color:${ok ? "#46e09a" : "#ff8a7a"}}p{margin:0;color:#b6c0d2;line-height:1.5}</style></head>
<body><div class="c"><h1>${esc(title)}</h1><p>${esc(text)}</p><p style="margin-top:14px;font-size:13px">You can close this tab and go back to the game.</p></div>
<script>try{window.opener&&window.opener.postMessage({vesselDiscord:${ok ? "true" : "false"}},"*")}catch(e){}</script></body></html>`)
    }
    try {
        if(req.query.error) return page("Not linked", "Discord sign-in was cancelled.", false)
        const { userId, discord: linked } = await discord.finish(req.query.code, req.query.state)
        // one Discord account, one game account
        const taken = await Users.exists({ _id: { $ne: userId }, "discord.id": linked.id, "discord.method": "oauth" })
        if(taken) return page("Not linked", "That Discord account is already linked to another game account.", false)
        await Users.updateOne({ _id: userId }, { $set: { discord: linked } })
        if(!linked.inGuild) return page("Join our Discord first", `Signed in as ${linked.username}, but you're not in our Discord yet. Join at ${discord.INVITE_URL}, then link again.`, false)
        page("Discord linked", `Signed in as ${linked.username} - you're a member.`, true)
    } catch (error) {
        page("Not linked", error?.message ?? "Something went wrong.", false)
    }
})

// REGISTERED PLAYER - the VesselPay card's "Send request" (works in any place; tcp is told too when the
// player is in the world). An admin grants it on tcp's Players tab, which gives the player ID
router.post("/registration", userAuth, discordLimit, async (req, res) => {
    try {
        const user = await Users.findById(req.userId, { isGuest: 1, security: 1, registration: 1 }).lean()
        if(!user) return res.json({ ok: false, error: "No account." })
        if(user.security?.banned) return res.json({ ok: false, error: "This account is banned." })
        if(user.isGuest) return res.json({ ok: false, error: "Guest accounts can't register - save your hero with a username and password first." })
        const reg = user.registration ?? {}
        if(reg.status === "registered" || reg.status === "requesting") return res.json({ ok: true, registration: { status: reg.status, playerId: reg.playerId || null } })
        await Users.updateOne({ _id: req.userId }, { $set: { "registration.status": "requesting", "registration.requestedAt": new Date() } })
        res.json({ ok: true, registration: { status: "requesting", playerId: null } })
    } catch (error) {
        console.error("[payouts/registration]", error?.message ?? error)
        res.json({ ok: false, error: "Couldn't send it - try again in a moment." })
    }
})

// before Discord sign-in is set up: the username the admin will look for
router.post("/discord/manual", userAuth, discordLimit, async (req, res) => {
    try {
        if(discord.oauthReady()) return res.json({ ok: false, error: "Use the Discord sign-in button." })
        const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase().replace(/^@/, "") : ""
        if(!DISCORD_NAME.test(username)) return res.json({ ok: false, error: "That isn't a Discord username (letters, numbers, _ and . only)." })
        await Users.updateOne({ _id: req.userId }, { $set: { discord: { username, method: "manual", verifiedAt: new Date(), inGuild: null } } })
        res.json({ ok: true })
    } catch (error) {
        res.json({ ok: false, error: "Something went wrong." })
    }
})

module.exports = router
