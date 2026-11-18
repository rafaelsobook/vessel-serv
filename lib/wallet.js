const Users = require("../models/userM.js")

// THE VESSELPAY WALLET - real Canadian cents, on the account (userM.js), written
// only here. tcp works out what each kill pays and credits it (credit); a
// withdrawal request moves the whole balance into `held` (hold) until an admin
// pays it (settlePaid) or rejects it (settleRejected).

const MIN_WITHDRAW_CENTS = 1000     // CA$10.00 - the user's minimum payout
const CURRENCY = "CAD"
const RECENT = 8

// the earning day, UTC - the daily cap counts within it
const dayKey = (now = Date.now()) => new Date(now).toISOString().slice(0, 10)
const count = v => Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
const isOwnerId = id => typeof id === "string" && /^[a-f0-9]{24}$/i.test(id)

/** A wallet made whole, as anyone may read it. */
function walletView(wallet, now = Date.now()){
    const w = wallet && typeof wallet === "object" ? wallet : {}
    const today = dayKey(now)
    return {
        cents: count(w.cents),
        held: count(w.held),
        paidCents: count(w.paidCents),
        voidedCents: count(w.voidedCents),
        forfeitedCents: count(w.forfeitedCents),
        deaths: count(w.deaths),
        earnedCents: count(w.earnedCents),
        kills: count(w.kills),
        best: count(w.best),
        lucky: count(w.lucky),
        day: today,
        dayCents: w.day === today ? count(w.dayCents) : 0,
        recent: Array.isArray(w.recent) ? w.recent.slice(0, RECENT) : [],
        currency: CURRENCY,
        minWithdrawCents: MIN_WITHDRAW_CENTS,
    }
}

const cleanRecent = list => (Array.isArray(list) ? list : []).slice(0, RECENT).map(r => ({
    n: String(r?.n ?? "Monster").slice(0, 40),
    c: count(r?.c),
    l: r?.l ? 1 : 0,
    t: Number.isFinite(r?.t) ? r.t : Date.now(),
}))

/**
 * Pays an account what tcp says its kills earned - within the day's cap (capCents,
 * 0 = none) and never while it's frozen. entry: { owner, cents, kills, lucky, best, recent }.
 * Returns { owner, credited, cents, dayCents, frozen } - credited may be less than asked.
 */
async function credit(entry, capCents = 0){
    const owner = String(entry?.owner ?? "")
    if(!isOwnerId(owner)) return { owner, credited: 0, error: "bad owner" }
    const user = await Users.findById(owner, { wallet: 1, security: 1 }).lean()
    if(!user) return { owner, credited: 0, error: "no such account" }
    const w = walletView(user.wallet)
    if(user.security?.frozen || user.security?.banned) return { owner, credited: 0, cents: w.cents, dayCents: w.dayCents, frozen: true }

    const asked = count(entry.cents)
    const room = capCents > 0 ? Math.max(0, capCents - w.dayCents) : Infinity
    const credited = Math.min(asked, room)
    const recent = cleanRecent([...cleanRecent(entry.recent), ...w.recent])
    await Users.updateOne({ _id: owner }, {
        $set: {
            "wallet.day": w.day,
            "wallet.dayCents": w.dayCents + credited,
            "wallet.best": Math.max(w.best, count(entry.best)),
            "wallet.recent": recent,
            "wallet.currency": CURRENCY,
        },
        $inc: {
            "wallet.cents": credited,
            "wallet.earnedCents": credited,
            "wallet.kills": count(entry.kills),
            "wallet.lucky": count(entry.lucky),
        },
    })
    return { owner, credited, cents: w.cents + credited, dayCents: w.dayCents + credited, frozen: false }
}

/** The whole balance into `held` for a withdrawal - null if it's under the minimum (or moved meanwhile). */
async function hold(owner){
    const user = await Users.findById(owner, { wallet: 1 }).lean()
    const amount = walletView(user?.wallet).cents
    if(amount < MIN_WITHDRAW_CENTS) return null
    // only if the balance still covers it - two taps at once can't both take it
    const updated = await Users.findOneAndUpdate(
        { _id: owner, "wallet.cents": { $gte: amount } },
        { $inc: { "wallet.cents": -amount, "wallet.held": amount } },
        { new: true },
    )
    return updated ? amount : null
}

/** A request paid out: the money leaves `held` for good. */
const settlePaid = (owner, amount) => Users.updateOne({ _id: owner }, { $inc: { "wallet.held": -amount, "wallet.paidCents": amount } })

/** A request turned down: back into the balance (refund) or gone (voided - it was cheated). */
const settleRejected = (owner, amount, refund) => Users.updateOne({ _id: owner }, refund
    ? { $inc: { "wallet.held": -amount, "wallet.cents": amount } }
    : { $inc: { "wallet.held": -amount, "wallet.voidedCents": amount } })

/**
 * The player died (permadeath - their character is deleted): the balance dies with them, atomically.
 * A withdrawal already asked for (`held`) stays in review - it left the balance before the death.
 * The lifetime totals stay for the admin (earnedCents, kills), plus what was lost this way.
 * Returns { owner, forfeited } - the cents that were wiped.
 */
async function forfeit(owner, reason = "died"){
    if(!isOwnerId(owner)) return { owner, forfeited: 0, error: "bad owner" }
    const before = await Users.findOneAndUpdate({ _id: owner }, {
        $set: { "wallet.cents": 0, "wallet.recent": [] },
        $inc: { "wallet.deaths": 1 },
    }, { returnDocument: "before", projection: { wallet: 1 } }).lean()
    if(!before) return { owner, forfeited: 0, error: "no such account" }
    const forfeited = count(before.wallet?.cents)
    await Users.updateOne({ _id: owner }, {
        $inc: { "wallet.forfeitedCents": forfeited },
        $set: { "wallet.lastForfeit": { cents: forfeited, at: new Date(), reason: String(reason).slice(0, 40) } },
    })
    return { owner, forfeited }
}

/** "CA$12.40" */
const money = cents => `CA$${(count(cents) / 100).toFixed(2)}`

module.exports = { MIN_WITHDRAW_CENTS, CURRENCY, dayKey, walletView, credit, hold, settlePaid, settleRejected, forfeit, money, isOwnerId }
