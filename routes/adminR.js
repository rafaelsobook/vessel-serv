const router = require("express").Router()

const Character = require("../models/charDetM.js")
const AdminWorld = require("../models/adminWorldM.js")

// The tcp server's master control (tcp/admin) uses this server for the two
// things that need the database: the placements an admin keeps across restarts,
// and moving a character that isn't online. Every route needs the admin key in
// x-admin-key - the same "rafadmin" the quest routes check - unless ADMIN_KEY is
// set in the environment. Unlike the older routes, a failure here comes back
// with a real status code (tcp is the only caller).
// the key check, the lockout after a few wrong guesses and the client address
// live in lib/guard.js now - the user routes need the same check
const { adminAuth } = require("../lib/guard.js")
router.use(adminAuth)

// ── the kept placements ──────────────────────────────────────────────────────
const WORLD_NAME = /^[a-z0-9_-]{1,40}$/i

router.get("/world-state/:name", async (req, res) => {
    try {
        if(!WORLD_NAME.test(req.params.name)) return res.status(400).json({ error: "bad name" })
        const doc = await AdminWorld.findOne({ name: req.params.name }).lean()
        res.json({ data: doc?.data ?? null, savedAt: doc?.updatedAt ?? null })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

router.put("/world-state/:name", async (req, res) => {
    try {
        if(!WORLD_NAME.test(req.params.name)) return res.status(400).json({ error: "bad name" })
        const data = req.body?.data
        if(!data || typeof data !== "object" || Array.isArray(data)) return res.status(400).json({ error: "data must be an object" })
        // only the lists the admin knows about
        const clean = {}
        for(const kind of ["enemies", "treasures", "grains", "mushrooms", "ores"]){
            clean[kind] = Array.isArray(data[kind]) ? data[kind].slice(0, 5000) : []
        }
        await AdminWorld.findOneAndUpdate({ name: req.params.name }, { name: req.params.name, data: clean }, { upsert: true, new: true, setDefaultsOnInsert: true })
        res.json({ ok: true })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── characters that aren't online ────────────────────────────────────────────
const CHARACTER_FIELDS = "owner name lvl x y z currentPlace prevPlace"
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

router.get("/characters", async (req, res) => {
    try {
        const q = String(req.query.q ?? "").trim()
        if(!q || q.length > 60) return res.status(400).json({ error: "give a name to look for" })
        const characters = await Character.find({ $or: [{ name: new RegExp(escapeRegex(q), "i") }, { owner: q }] })
            .select(CHARACTER_FIELDS).limit(20).lean()
        res.json({ characters })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

const inRange = (value, min, max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max

router.post("/characters/:owner/reposition", async (req, res) => {
    try {
        const { placeId, name, areaType, x, y, z } = req.body ?? {}
        if(!Number.isInteger(placeId) || !inRange(placeId, 0, 100000)) return res.status(400).json({ error: "bad place" })
        if(typeof name !== "string" || typeof areaType !== "string" || name.length > 60 || areaType.length > 30) return res.status(400).json({ error: "bad place name" })
        if(!inRange(x, -1e6, 1e6) || !inRange(z, -1e6, 1e6) || !inRange(y, -1000, 10000)) return res.status(400).json({ error: "bad position" })

        // dotted paths: only these fields change, the rest of currentPlace stays
        const character = await Character.findOneAndUpdate(
            { owner: req.params.owner },
            { $set: { x, y, z, "currentPlace.placeId": placeId, "currentPlace.name": name, "currentPlace.areaType": areaType } },
            { new: true }
        ).select(CHARACTER_FIELDS).lean()
        if(!character) return res.status(404).json({ error: "no such character" })
        res.json({ ok: true, character })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ══ SECURITY + VESSELPAY (2026-11-18) ═════════════════════════════════════════
// tcp's side of the money and the accounts:
//   sessions/verify     is a player's login token real? (tcp join-world, once a connection)
//   economy/:name       what a kill pays - the settings the admin page edits
//   wallets/credit      kills tcp has paid out, batched
//   withdrawals         the review queue: paid / rejected (refunded or voided)
//   users/:owner/...    ban, freeze, anti-cheat flags, one account's whole story
const Users = require("../models/userM.js")
const Withdrawal = require("../models/withdrawalM.js")
const { userIdOf } = require("../lib/guard.js")
const wallet = require("../lib/wallet.js")
const discord = require("../lib/discord.js")

const ownerOk = owner => wallet.isOwnerId(String(owner ?? ""))
// a player's Registered Player status as tcp, the admin page and the game see it
const registrationView = user => ({ status: user?.registration?.status || "none", playerId: user?.registration?.playerId || null, requestedAt: user?.registration?.requestedAt || null, registeredAt: user?.registration?.registeredAt || null })
const shortText = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : ""

// ── sessions ─────────────────────────────────────────────────────────────────
// body { owner, token } - whether the token is that account's (tokenState: "valid" |
// "missing" | "invalid" | "mismatch"), and the account's standing and wallet either way,
// so a ban reaches even a client too old to send a token
router.post("/sessions/verify", async (req, res) => {
    try {
        const owner = String(req.body?.owner ?? "")
        if(!ownerOk(owner)) return res.json({ ok: false, tokenState: "invalid", reason: "badowner" })
        const token = req.body?.token
        const id = userIdOf(token)
        const tokenState = !token ? "missing" : !id ? "invalid" : id !== owner ? "mismatch" : "valid"
        const user = await Users.findById(owner).lean()
        if(!user) return res.json({ ok: false, tokenState, reason: "noaccount" })
        res.json({
            ok: tokenState === "valid", tokenState, id: owner, username: user.username, isGuest: !!user.isGuest,
            banned: !!user.security?.banned, bannedReason: user.security?.bannedReason ?? "",
            frozen: !!user.security?.frozen, frozenReason: user.security?.frozenReason ?? "",
            // serious anti-cheat flags kept on the account - tcp's payout record check fails on any
            badFlags: (user.security?.flags ?? []).filter(f => f?.severity === "bad").length,
            registration: registrationView(user),
            wallet: wallet.walletView(user.wallet),
        })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── economy settings ─────────────────────────────────────────────────────────
// only the slimes pay (tcp/admin/economy.ts): this much each, this often
const SLIME_KINDS = ["waterslime", "fireslime", "electricslime"]
const ECONOMY_DEFAULTS = { enabled: true, payChance: 0.5, slimePay: { waterslime: 5, fireslime: 10, electricslime: 15 }, dailyCapCents: 200, maxHitFlag: 3000 }
const clampNum = (value, min, max, fallback) => typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
function cleanEconomy(data){
    const d = data && typeof data === "object" ? data : {}
    const pay = d.slimePay && typeof d.slimePay === "object" ? d.slimePay : {}
    return {
        enabled: typeof d.enabled === "boolean" ? d.enabled : ECONOMY_DEFAULTS.enabled,
        payChance: clampNum(d.payChance, 0, 1, ECONOMY_DEFAULTS.payChance),
        slimePay: Object.fromEntries(SLIME_KINDS.map(kind => [kind, Math.round(clampNum(pay[kind], 0, 10000, ECONOMY_DEFAULTS.slimePay[kind]))])),
        dailyCapCents: Math.round(clampNum(d.dailyCapCents, 0, 100000, ECONOMY_DEFAULTS.dailyCapCents)),
        maxHitFlag: Math.round(clampNum(d.maxHitFlag, 100, 1e7, ECONOMY_DEFAULTS.maxHitFlag)),
    }
}
router.get("/economy/:name", async (req, res) => {
    try {
        if(!WORLD_NAME.test(req.params.name)) return res.status(400).json({ error: "bad name" })
        const doc = await AdminWorld.findOne({ name: `economy-${req.params.name}` }).lean()
        res.json({ settings: cleanEconomy(doc?.data), minWithdrawCents: wallet.MIN_WITHDRAW_CENTS, currency: wallet.CURRENCY })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})
router.put("/economy/:name", async (req, res) => {
    try {
        if(!WORLD_NAME.test(req.params.name)) return res.status(400).json({ error: "bad name" })
        const settings = cleanEconomy(req.body?.settings)
        await AdminWorld.findOneAndUpdate({ name: `economy-${req.params.name}` }, { name: `economy-${req.params.name}`, data: settings }, { upsert: true, new: true, setDefaultsOnInsert: true })
        res.json({ settings })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── limited tomes ────────────────────────────────────────────────────────────
// how many copies of each Legendary / God tier skill book have been found in this world -
// tcp (recources/tomeSupply.ts) keeps the count and decides; this only keeps it across restarts.
// body { counts: { <skillName>: n } }
const cleanCounts = counts => Object.fromEntries(Object.entries(counts && typeof counts === "object" ? counts : {})
    .filter(([name, n]) => /^[a-z]{2,40}$/.test(name) && Number.isFinite(n))
    .map(([name, n]) => [name, Math.max(0, Math.min(1000, Math.round(n)))]))
// Market orders whose copy tcp already took - so a retry after a restart can't take a second one
// (routes/shopR.js asks tcp to sell a copy only after it has the money)
const cleanShopOrders = list => (Array.isArray(list) ? list : []).filter(id => typeof id === "string" && /^[a-f0-9]{24}$/i.test(id)).slice(-2000)
router.get("/tomes/:name", async (req, res) => {
    try {
        if(!WORLD_NAME.test(req.params.name)) return res.status(400).json({ error: "bad name" })
        const doc = await AdminWorld.findOne({ name: `tomes-${req.params.name}` }).lean()
        res.json({ counts: cleanCounts(doc?.data?.counts), shopOrders: cleanShopOrders(doc?.data?.shopOrders) })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})
router.put("/tomes/:name", async (req, res) => {
    try {
        if(!WORLD_NAME.test(req.params.name)) return res.status(400).json({ error: "bad name" })
        const counts = cleanCounts(req.body?.counts)
        const shopOrders = cleanShopOrders(req.body?.shopOrders)
        await AdminWorld.findOneAndUpdate({ name: `tomes-${req.params.name}` }, { name: `tomes-${req.params.name}`, data: { counts, shopOrders } }, { upsert: true, new: true, setDefaultsOnInsert: true })
        res.json({ counts, shopOrders })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── the Vessel Market's orders (routes/shopR.js) ──────────────────────────────
// the latest orders and what they've earned, for the master control. ?status= narrows it, ?owner= is one account.
router.get("/shop/orders", async (req, res) => {
    try {
        const Order = require("../models/shopOrderM.js")
        const filter = {}
        if(typeof req.query.status === "string" && /^[a-z]{3,12}$/.test(req.query.status)) filter.status = req.query.status
        if(typeof req.query.owner === "string" && wallet.isOwnerId(req.query.owner)) filter.owner = req.query.owner
        const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(200).lean()
        const totals = await Order.aggregate([
            { $match: { status: { $in: ["paid", "delivered"] } } },
            { $group: { _id: "$method", cents: { $sum: "$amountCents" }, orders: { $sum: 1 } } },
        ])
        res.json({ totals: Object.fromEntries(totals.map(t => [t._id, { cents: t.cents, orders: t.orders }])), orders })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── a death ──────────────────────────────────────────────────────────────────
// tcp heard a player die ("will-die"): their balance goes with them (lib/wallet.js forfeit)
router.post("/wallets/:owner/forfeit", async (req, res) => {
    try {
        const owner = String(req.params.owner)
        if (!wallet.isOwnerId(owner)) return res.status(400).json({ error: "not an account" })
        res.json(await wallet.forfeit(owner, String(req.body?.reason ?? "died")))
    } catch (err) {
        res.status(500).json({ error: err?.message ?? "forfeit failed" })
    }
})

// ── crediting kills ──────────────────────────────────────────────────────────
// body { capCents, credits: [{ owner, cents, kills, lucky, best, recent }] }
router.post("/wallets/credit", async (req, res) => {
    try {
        const credits = Array.isArray(req.body?.credits) ? req.body.credits.slice(0, 500) : []
        const cap = Math.round(clampNum(req.body?.capCents, 0, 100000, 0))
        const results = []
        // one at a time - each is a read then a write on that account
        for(const entry of credits) results.push(await wallet.credit(entry, cap))
        res.json({ results })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})
router.get("/wallets/:owner", async (req, res) => {
    try {
        if(!ownerOk(req.params.owner)) return res.status(400).json({ error: "bad owner" })
        const user = await Users.findById(req.params.owner, { wallet: 1, security: 1 }).lean()
        if(!user) return res.status(404).json({ error: "no such account" })
        res.json({ wallet: wallet.walletView(user.wallet), frozen: !!user.security?.frozen, banned: !!user.security?.banned })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── the withdrawal queue ─────────────────────────────────────────────────────
router.get("/withdrawals", async (req, res) => {
    try {
        const status = String(req.query.status ?? "pending")
        const filter = ["pending", "paid", "rejected"].includes(status) ? { status } : {}
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100))
        const list = await Withdrawal.find(filter).sort({ status: 1, createdAt: status === "pending" ? 1 : -1 }).limit(limit).lean()
        // for each: the account as it is now, and anyone else paid to the same PayPal
        const owners = [...new Set(list.map(w => w.owner))].filter(ownerOk)
        const users = await Users.find({ _id: { $in: owners } }, { username: 1, isGuest: 1, createdAt: 1, wallet: 1, security: 1, discord: 1 }).lean()
        const byId = new Map(users.map(u => [String(u._id), u]))
        const rows = []
        for(const w of list){
            const user = byId.get(w.owner)
            const sharing = await Withdrawal.distinct("owner", { paypal: w.paypal, owner: { $ne: w.owner } })
            rows.push({
                ...w,
                account: user ? {
                    username: user.username, isGuest: !!user.isGuest, createdAt: user.createdAt,
                    wallet: wallet.walletView(user.wallet),
                    banned: !!user.security?.banned, frozen: !!user.security?.frozen,
                    flags: (user.security?.flags ?? []).slice(-30),
                    discord: discord.discordStatus(user.discord),
                } : null,
                samePaypalOwners: sharing.slice(0, 10),
            })
        }
        res.json({ withdrawals: rows })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// body { txnId, note, by } - PayPal's transaction id, so the payment can be traced
router.post("/withdrawals/:id/paid", async (req, res) => {
    try {
        const txnId = shortText(req.body?.txnId, 80)
        if(!txnId) return res.status(400).json({ error: "the PayPal transaction id is required" })
        const done = await Withdrawal.findOneAndUpdate(
            { _id: req.params.id, status: "pending" },
            { $set: { status: "paid", txnId, note: shortText(req.body?.note, 500), decidedAt: new Date(), decidedBy: shortText(req.body?.by, 80) } },
            { new: true },
        )
        if(!done) return res.status(409).json({ error: "not a pending request (already decided?)" })
        await wallet.settlePaid(done.owner, done.amountCents)
        res.json({ ok: true, withdrawal: done })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// body { reason, refund, note, by } - refund true puts the money back, false voids it (cheated)
router.post("/withdrawals/:id/reject", async (req, res) => {
    try {
        const reason = shortText(req.body?.reason, 300)
        if(!reason) return res.status(400).json({ error: "say why - the player sees it" })
        const refund = req.body?.refund !== false
        const done = await Withdrawal.findOneAndUpdate(
            { _id: req.params.id, status: "pending" },
            { $set: { status: "rejected", refunded: refund, reason, note: shortText(req.body?.note, 500), decidedAt: new Date(), decidedBy: shortText(req.body?.by, 80) } },
            { new: true },
        )
        if(!done) return res.status(409).json({ error: "not a pending request (already decided?)" })
        await wallet.settleRejected(done.owner, done.amountCents, refund)
        res.json({ ok: true, withdrawal: done })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// the totals at a glance
router.get("/payout-stats", async (req, res) => {
    try {
        const [walletSums] = await Users.aggregate([{ $group: {
            _id: null,
            balances: { $sum: { $ifNull: ["$wallet.cents", 0] } },
            held: { $sum: { $ifNull: ["$wallet.held", 0] } },
            paid: { $sum: { $ifNull: ["$wallet.paidCents", 0] } },
            earned: { $sum: { $ifNull: ["$wallet.earnedCents", 0] } },
            voided: { $sum: { $ifNull: ["$wallet.voidedCents", 0] } },
            ready: { $sum: { $cond: [{ $gte: [{ $ifNull: ["$wallet.cents", 0] }, wallet.MIN_WITHDRAW_CENTS] }, 1, 0] } },
        } }])
        const pending = await Withdrawal.aggregate([{ $match: { status: "pending" } }, { $group: { _id: null, count: { $sum: 1 }, cents: { $sum: "$amountCents" } } }])
        res.json({
            currency: wallet.CURRENCY, minWithdrawCents: wallet.MIN_WITHDRAW_CENTS,
            balances: walletSums?.balances ?? 0, held: walletSums?.held ?? 0, paid: walletSums?.paid ?? 0,
            earned: walletSums?.earned ?? 0, voided: walletSums?.voided ?? 0, readyAccounts: walletSums?.ready ?? 0,
            pendingCount: pending[0]?.count ?? 0, pendingCents: pending[0]?.cents ?? 0,
            discordOAuth: discord.oauthReady(),
        })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── accounts ─────────────────────────────────────────────────────────────────
router.get("/users/:owner", async (req, res) => {
    try {
        if(!ownerOk(req.params.owner)) return res.status(400).json({ error: "bad owner" })
        const user = await Users.findById(req.params.owner, { password: 0 }).lean()
        if(!user) return res.status(404).json({ error: "no such account" })
        const withdrawals = await Withdrawal.find({ owner: req.params.owner }).sort({ createdAt: -1 }).limit(20).lean()
        res.json({
            account: { _id: user._id, username: user.username, isGuest: !!user.isGuest, createdAt: user.createdAt, discord: discord.discordStatus(user.discord), security: user.security ?? {}, registration: registrationView(user) },
            wallet: wallet.walletView(user.wallet),
            withdrawals,
        })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ── registered players ───────────────────────────────────────────────────────
// body { status: "requesting" | "registered" | "none", playerId } - tcp sends "requesting" for the player
// (their VesselPay card) and "registered" with the ID it made when an admin grants it; "none" takes it back
const PLAYER_ID = /^VP-[A-Z0-9]{4}-[A-Z0-9]{4}$/
router.post("/users/:owner/registration", async (req, res) => {
    try {
        if(!ownerOk(req.params.owner)) return res.status(400).json({ error: "bad owner" })
        const user = await Users.findById(req.params.owner, { username: 1, isGuest: 1, registration: 1 }).lean()
        if(!user) return res.status(404).json({ error: "no such account" })
        const status = String(req.body?.status ?? "")
        let set
        if(status === "requesting"){
            // already registered, or already asked (keeps when they first asked): nothing to change
            if(user.registration?.status === "registered" || user.registration?.status === "requesting") return res.json({ ok: true, username: user.username, registration: registrationView(user) })
            if(user.isGuest) return res.status(400).json({ error: "Guest accounts can't register - save your hero with a username and password first." })
            set = { "registration.status": "requesting", "registration.requestedAt": new Date() }
        } else if(status === "registered"){
            const playerId = String(req.body?.playerId ?? "")
            if(!PLAYER_ID.test(playerId)) return res.status(400).json({ error: "bad player id" })
            if(await Users.exists({ _id: { $ne: user._id }, "registration.playerId": playerId })) return res.status(409).json({ error: "player id taken" })
            // registered once keeps its ID
            const keep = user.registration?.status === "registered" && user.registration?.playerId
            set = { "registration.status": "registered", "registration.playerId": keep || playerId, "registration.registeredAt": keep ? user.registration.registeredAt : new Date() }
        } else if(status === "none"){
            set = { "registration.status": "none", "registration.playerId": null, "registration.requestedAt": null, "registration.registeredAt": null }
        } else return res.status(400).json({ error: "bad status" })
        const updated = await Users.findByIdAndUpdate(user._id, { $set: set }, { new: true, projection: { username: 1, registration: 1 } }).lean()
        res.json({ ok: true, username: updated.username, registration: registrationView(updated) })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// ?status=requesting (default) - who's waiting, oldest first; tcp's Players tab lists them, online or not
router.get("/registrations", async (req, res) => {
    try {
        const status = ["requesting", "registered"].includes(req.query.status) ? req.query.status : "requesting"
        const users = await Users.find({ "registration.status": status }, { username: 1, registration: 1 })
            .sort(status === "requesting" ? { "registration.requestedAt": 1 } : { "registration.registeredAt": -1 }).limit(200).lean()
        res.json({ players: users.map(u => ({ owner: String(u._id), username: u.username, ...registrationView(u) })) })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// body { banned, reason } - a banned account can't log in or join the world
router.post("/users/:owner/ban", async (req, res) => {
    try {
        if(!ownerOk(req.params.owner)) return res.status(400).json({ error: "bad owner" })
        const banned = req.body?.banned !== false
        const user = await Users.findByIdAndUpdate(req.params.owner, { $set: {
            "security.banned": banned,
            "security.bannedReason": banned ? shortText(req.body?.reason, 300) : "",
            "security.bannedAt": banned ? new Date() : null,
        } }, { new: true }).lean()
        if(!user) return res.status(404).json({ error: "no such account" })
        res.json({ ok: true, username: user.username, banned })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// body { frozen, reason } - a frozen account plays on but earns nothing and can't withdraw
router.post("/users/:owner/freeze", async (req, res) => {
    try {
        if(!ownerOk(req.params.owner)) return res.status(400).json({ error: "bad owner" })
        const frozen = req.body?.frozen !== false
        const user = await Users.findByIdAndUpdate(req.params.owner, { $set: {
            "security.frozen": frozen,
            "security.frozenReason": frozen ? shortText(req.body?.reason, 300) : "",
        } }, { new: true }).lean()
        if(!user) return res.status(404).json({ error: "no such account" })
        res.json({ ok: true, username: user.username, frozen })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// body { flags: [{ t, kind, severity, detail }] } - what tcp's anti-cheat saw, kept with the account
router.post("/users/:owner/flags", async (req, res) => {
    try {
        if(!ownerOk(req.params.owner)) return res.status(400).json({ error: "bad owner" })
        const flags = (Array.isArray(req.body?.flags) ? req.body.flags : []).slice(0, 50).map(f => ({
            t: Number.isFinite(f?.t) ? f.t : Date.now(),
            kind: shortText(f?.kind, 40),
            severity: ["info", "warn", "bad"].includes(f?.severity) ? f.severity : "warn",
            detail: shortText(f?.detail, 200),
        }))
        if(!flags.length) return res.json({ ok: true })
        await Users.updateOne({ _id: req.params.owner }, { $push: { "security.flags": { $each: flags, $slice: -50 } } })
        res.json({ ok: true })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// an admin looked into the flags and cleared them - payouts' record check passes again
router.post("/users/:owner/flags/clear", async (req, res) => {
    try {
        if(!ownerOk(req.params.owner)) return res.status(400).json({ error: "bad owner" })
        await Users.updateOne({ _id: req.params.owner }, { $set: { "security.flags": [] } })
        res.json({ ok: true })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

router.get("/banned", async (req, res) => {
    try {
        const users = await Users.find({ $or: [{ "security.banned": true }, { "security.frozen": true }] }, { username: 1, security: 1 }).limit(200).lean()
        res.json({ users: users.map(u => ({ owner: String(u._id), username: u.username, banned: !!u.security?.banned, bannedReason: u.security?.bannedReason ?? "", bannedAt: u.security?.bannedAt ?? null, frozen: !!u.security?.frozen, frozenReason: u.security?.frozenReason ?? "" })) })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

module.exports = router
