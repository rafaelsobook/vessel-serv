const router = require("express").Router()

const Users = require("../models/userM.js")
const Character = require("../models/charDetM.js")
const Order = require("../models/shopOrderM.js")
const { userAuth, rateLimit, clientIp } = require("../lib/guard.js")
const catalog = require("../lib/shopCatalog.js")
const tcp = require("../lib/tcpShop.js")
const { getStripe, webhookSecret, isLive } = require("../lib/stripeClient.js")

// THE VESSEL MARKET (client/src/shop/) - skill tomes for real money. REAL MONEY, so the rules are strict:
//
//   - The server alone decides WHAT is for sale and FOR HOW MUCH (lib/shopCatalog.js, from the day number).
//     The client sends an sku and a way to pay; a price, a skill or an owner from the client is never read.
//   - A buyer is a real account (no guest), level 10 or more (the character's saved level), not banned.
//     VesselPay can't be spent by a frozen account (it's held back from cash-outs for the same reason).
//   - Card payments go through Stripe Checkout (hosted page - card numbers never touch this server).
//     The ONLY thing that ever marks a card order paid is Stripe's signed webhook, checked against the
//     amount, the currency and the order's own session. The page the player lands on proves nothing.
//   - VesselPay is debited with ONE atomic update that also checks the balance; refunds are idempotent
//     (a marker on the account, wallet.shopOps), so a retry can never pay twice.
//   - A Legendary tome is a copy from tcp's limited pool. tcp is asked AFTER the money is secured; if the
//     copy is gone the order is refunded at once (wallet back / Stripe refund) - never a charge without a tome.
//   - Every step is safe to repeat; a sweeper resumes anything a crash left half way.
//
// pending -> fulfilling -> paid -> delivered (client collects the tome and says so). See models/shopOrderM.js.

const CURRENCY = "CAD"
const HOLD_MS = 35 * 60 * 1000          // a pending card checkout counts against limits and stock this long (Stripe expires it at 30)
const STALE_FULFIL_MS = 90 * 1000
const CHECKOUT_MINUTES = 30

const buyLimit = rateLimit({ windowMs: 60 * 1000, max: 8, keyOf: req => `u:${req.userId}` })
const readLimit = rateLimit({ windowMs: 60 * 1000, max: 60, keyOf: req => `u:${req.userId}` })

const isId = v => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v)
const money = cents => `CA$${(cents / 100).toFixed(2)}`
const answer = (res, error, message, extra = {}) => res.json({ ok: false, error, message, ...extra })
const baseUrl = () => (process.env.PUBLIC_URL || (process.env.RENDER ? "https://vessel-serv.onrender.com" : `http://localhost:${process.env.PORT || 8100}`)).replace(/\/+$/, "")

// one buy at a time per account (a double click, two tabs) - the checks below read, then write
const busy = new Set()
async function exclusive(owner, fn){
    if(busy.has(owner)) return { busy: true }
    busy.add(owner)
    try { return await fn() } finally { busy.delete(owner) }
}

// ── who may shop ─────────────────────────────────────────────────────────────
async function loadBuyer(req, charId){
    const user = await Users.findById(req.userId, { isGuest: 1, wallet: 1, security: 1, username: 1 }).lean()
    if(!user) return { error: ["noaccount", "That account can't be found."] }
    if(user.security?.banned) return { error: ["banned", "This account can't shop."] }
    if(user.isGuest) return { error: ["guest", "Save your hero with a username first - guests can't buy from the market."], user }
    if(!isId(charId)) return { error: ["nochar", "Pick a hero to shop with."], user }
    const character = await Character.findById(charId, { owner: 1, lvl: 1, name: 1 }).lean()
    if(!character || String(character.owner) !== String(req.userId)) return { error: ["nochar", "That hero isn't yours."], user }
    if((character.lvl ?? 1) < catalog.MIN_LEVEL) return { error: ["level", `The market opens to heroes of level ${catalog.MIN_LEVEL}.`], user, character }
    return { user, character }
}

// what this account already has on today's shelf (money in, or a card checkout still open)
async function activeOrders(owner, day){
    return Order.find({
        owner, day,
        $or: [{ status: { $in: ["fulfilling", "paid", "delivered"] } }, { status: "pending", createdAt: { $gt: new Date(Date.now() - HOLD_MS) } }],
    }, { sku: 1, status: 1, method: 1, checkoutUrl: 1, skillName: 1 }).lean()
}

// copies of each Legendary tome the market may still sell: tcp's count, less the card checkouts still open
async function stockFor(items, options){
    const limited = items.filter(i => i.limited).map(i => i.skillName)
    if(!limited.length) return {}
    const left = await tcp.legendaryLeft(limited, options)
    const out = {}
    const holds = await Order.aggregate([
        { $match: { skillName: { $in: limited }, $or: [{ status: "fulfilling" }, { status: "pending", createdAt: { $gt: new Date(Date.now() - HOLD_MS) } }] } },
        { $group: { _id: "$skillName", n: { $sum: 1 } } },
    ])
    const held = Object.fromEntries(holds.map(h => [h._id, h.n]))
    limited.forEach(skill => { out[skill] = left && Number.isFinite(left[skill]) ? Math.max(0, left[skill] - (held[skill] ?? 0)) : null })
    return out
}

// ── the shelf ────────────────────────────────────────────────────────────────
router.get("/today", userAuth, readLimit, async (req, res) => {
    try {
        const now = Date.now(), day = catalog.dayNumber(now)
        const user = await Users.findById(req.userId, { isGuest: 1, wallet: 1, security: 1 }).lean()
        if(!user) return answer(res, "noaccount", "That account can't be found.")
        let level = null
        if(isId(String(req.query.charId ?? ""))){
            const character = await Character.findById(String(req.query.charId), { owner: 1, lvl: 1 }).lean()
            if(character && String(character.owner) === String(req.userId)) level = character.lvl ?? 1
        }
        const items = catalog.catalogFor(day)
        const [stock, mine, waiting] = await Promise.all([
            stockFor(items),
            activeOrders(req.userId, day),
            Order.find({ owner: req.userId, status: "paid" }, { _id: 1 }).lean(),
        ])
        const stripe = getStripe()
        res.json({
            ok: true, now, day, resetAt: catalog.resetAt(day), currency: CURRENCY,
            minLevel: catalog.MIN_LEVEL, level, guest: !!user.isGuest,
            cardEnabled: !!stripe && !!webhookSecret(), cardLive: isLive(),
            walletCents: Math.max(0, Math.floor(user.wallet?.cents ?? 0)),
            walletFrozen: !!user.security?.frozen,
            perDay: { perSku: catalog.MAX_PER_SKU_PER_DAY, total: catalog.MAX_ORDERS_PER_DAY, used: mine.length },
            waiting: waiting.length,
            items: items.map(item => {
                const owned = mine.filter(o => o.sku === item.sku)
                const left = item.limited ? (stock[item.skillName] ?? null) : null
                return {
                    ...item,
                    left,
                    copies: item.limited ? catalog.LIMITED_COPIES : null,
                    soldOut: item.limited && left === 0,
                    stockUnknown: item.limited && left === null,
                    bought: owned.some(o => o.status !== "pending"),
                    checkout: owned.find(o => o.status === "pending" && o.checkoutUrl) ? String(owned.find(o => o.status === "pending")._id) : null,
                }
            }),
        })
    } catch(error){
        console.error("[shop] /today", error)
        res.json({ ok: false, error: "server", message: "The market is closed for the moment." })
    }
})

// ── buying ───────────────────────────────────────────────────────────────────
router.post("/buy", userAuth, buyLimit, async (req, res) => {
    try {
        const { sku, method, charId } = req.body ?? {}
        if(method !== "wallet" && method !== "card") return answer(res, "method", "Choose how to pay.")
        const item = catalog.findOnShelf(sku)
        if(!item) return answer(res, "gone", "That tome isn't on today's shelf any more.")

        const result = await exclusive(String(req.userId), async () => {
            const buyer = await loadBuyer(req, charId)
            if(buyer.error) return answer(res, buyer.error[0], buyer.error[1])
            const day = catalog.dayNumber()
            const mine = await activeOrders(req.userId, day)
            if(mine.length >= catalog.MAX_ORDERS_PER_DAY) return answer(res, "limit", `Only ${catalog.MAX_ORDERS_PER_DAY} purchases a day.`)
            const same = mine.filter(o => o.sku === item.sku)
            const open = same.find(o => o.status === "pending" && o.checkoutUrl)
            if(open && method === "card") return res.json({ ok: true, orderId: String(open._id), url: open.checkoutUrl, resumed: true })
            if(same.length >= catalog.MAX_PER_SKU_PER_DAY) return answer(res, "limit", open ? "You already have a checkout open for this tome - finish or cancel it first." : "You've already bought this tome today.")

            if(item.limited){
                const stock = (await stockFor([item], { fresh: true }))[item.skillName]
                if(stock === null) return answer(res, "stock", "The market can't count its copies right now - try again in a moment.")
                if(stock <= 0) return answer(res, "soldout", "That tome has sold out.")
            }

            const order = await Order.create({
                owner: String(req.userId), characterId: String(charId), day, sku: item.sku, skillName: item.skillName, rank: item.rank,
                amountCents: item.priceCents, currency: CURRENCY, method, ip: clientIp(req),
            })
            return method === "wallet" ? payWithWallet(res, order, buyer.user) : payWithCard(res, order, item)
        })
        if(result?.busy) return answer(res, "busy", "One moment - your last purchase is still going through.")
    } catch(error){
        console.error("[shop] /buy", error)
        if(!res.headersSent) res.json({ ok: false, error: "server", message: "That didn't go through - nothing was charged. Try again." })
    }
})

async function payWithWallet(res, order, user){
    if(user.security?.frozen){
        await Order.updateOne({ _id: order._id }, { status: "failed", reason: "frozen" })
        return answer(res, "frozen", "VesselPay is on hold for this account.")
    }
    const op = `d:${order._id}`
    // ONE update: enough balance, not already debited for this order, and the account in good standing
    const done = await Users.updateOne({
        _id: order.owner, "wallet.cents": { $gte: order.amountCents }, "wallet.shopOps": { $ne: op },
        "security.banned": { $ne: true }, "security.frozen": { $ne: true },
    }, {
        $inc: { "wallet.cents": -order.amountCents, "wallet.spentCents": order.amountCents },
        $push: { "wallet.shopOps": { $each: [op], $slice: -300 } },
    })
    if(done.modifiedCount !== 1){
        await Order.updateOne({ _id: order._id }, { status: "failed", reason: "balance" })
        return answer(res, "balance", "Not enough VesselPay for that.")
    }
    await Order.updateOne({ _id: order._id }, { debited: true })
    const finished = await fulfil(order._id)
    return respondFinished(res, order, finished)
}

async function respondFinished(res, order, finished){
    const fresh = finished ?? await Order.findById(order._id).lean()
    const wallet = (await Users.findById(order.owner, { wallet: 1 }).lean())?.wallet
    const walletCents = Math.max(0, Math.floor(wallet?.cents ?? 0))
    if(fresh?.status === "paid" || fresh?.status === "delivered") return res.json({ ok: true, orderId: String(order._id), status: "paid", walletCents })
    if(fresh?.status === "refunded") return answer(res, fresh.reason || "refunded", refundMessage(fresh), { walletCents })
    // still fulfilling (tcp slow): the client keeps asking /order/:id
    return res.json({ ok: true, orderId: String(order._id), status: fresh?.status ?? "fulfilling", walletCents })
}
const refundMessage = order => order.reason === "soldout"
    ? `That tome sold out a moment ago - your ${order.method === "wallet" ? "VesselPay was returned" : "card payment is being refunded"}.`
    : `The tome couldn't be delivered - your ${order.method === "wallet" ? "VesselPay was returned" : "card payment is being refunded"}.`

async function payWithCard(res, order, item){
    const stripe = getStripe()
    if(!stripe || !webhookSecret()){
        await Order.updateOne({ _id: order._id }, { status: "failed", reason: "nocard" })
        return answer(res, "nocard", "Card payments aren't switched on yet - pay with VesselPay for now.")
    }
    let session
    try {
        session = await stripe.checkout.sessions.create({
            mode: "payment",
            client_reference_id: String(order._id),
            metadata: { orderId: String(order._id), owner: order.owner, sku: order.sku },
            line_items: [{
                quantity: 1,
                price_data: {
                    currency: CURRENCY.toLowerCase(), unit_amount: order.amountCents,
                    product_data: { name: item.dn, description: `A ${item.rank === 3 ? "Legendary" : "High"} skill tome for Vessel - delivered to your bag in the game.` },
                },
            }],
            payment_intent_data: { description: `Vessel Market - ${item.dn}`, metadata: { orderId: String(order._id), owner: order.owner } },
            success_url: `${baseUrl()}/shop/thanks`,
            cancel_url: `${baseUrl()}/shop/cancelled`,
            expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_MINUTES * 60,
        }, { idempotencyKey: `checkout-${order._id}` })
    } catch(error){
        console.error("[shop] Stripe couldn't open a checkout:", error?.message)
        await Order.updateOne({ _id: order._id }, { status: "failed", reason: "stripe" })
        return answer(res, "stripe", "The card checkout couldn't open - nothing was charged. Try again.")
    }
    await Order.updateOne({ _id: order._id }, { stripeSessionId: session.id, checkoutUrl: session.url })
    return res.json({ ok: true, orderId: String(order._id), url: session.url })
}

// ── fulfilling: money is secured -> the copy is taken -> the tome is owed ───────
// Safe to run twice, at once, or after a crash: the claim is one atomic update, tcp's sell is idempotent
// per order, and the refunds are marked.
async function fulfil(orderId, { fromFailed = false } = {}){
    const claimable = [{ status: "pending" }, { status: "fulfilling", fulfillStartedAt: { $lt: new Date(Date.now() - STALE_FULFIL_MS) } }]
    // a card checkout we gave up on (cancelled, expired) that the customer paid anyway: Stripe's word wins
    if(fromFailed) claimable.push({ status: "failed", method: "card" })
    const order = await Order.findOneAndUpdate({ _id: orderId, $or: claimable }, { $set: { status: "fulfilling", fulfillStartedAt: new Date(), reason: "" } }, { returnDocument: "after" })
    if(!order) return null
    if(order.rank === 3 && !order.copyTaken){
        const sold = await tcp.sellCopy(order.skillName, String(order._id))
        if(!sold.ok){
            // out of copies - or tcp can't be reached, which for money already taken means the same: give it back
            return refund(order, sold.reason === "soldout" ? "soldout" : "unavailable")
        }
        await Order.updateOne({ _id: order._id }, { copyTaken: true })
    }
    return Order.findOneAndUpdate({ _id: order._id, status: "fulfilling" }, { status: "paid", paidAt: new Date() }, { returnDocument: "after" })
}

// the money goes back, the copy goes back, the order says so. Each step marked, each safe to repeat.
async function refund(order, reason){
    if(order.rank === 3 && order.copyTaken){
        if(!(await tcp.releaseCopy(order.skillName, String(order._id)))) throw new Error("couldn't give the copy back yet")
        await Order.updateOne({ _id: order._id }, { copyTaken: false })
    }
    if(order.method === "wallet"){
        const op = `r:${order._id}`
        // credited once: the marker and the money move in one update
        await Users.updateOne({ _id: order.owner, "wallet.shopOps": { $ne: op } }, {
            $inc: { "wallet.cents": order.amountCents, "wallet.spentCents": -order.amountCents },
            $push: { "wallet.shopOps": { $each: [op], $slice: -300 } },
        })
        // an order that never debited (the crash came before it) has nothing to give back
    } else {
        const stripe = getStripe()
        if(!stripe) throw new Error("Stripe isn't configured - can't refund")
        const refundDone = await stripe.refunds.create({ payment_intent: order.stripePaymentIntent, reason: "requested_by_customer", metadata: { orderId: String(order._id), why: reason } }, { idempotencyKey: `refund-${order._id}` })
        await Order.updateOne({ _id: order._id }, { stripeRefundId: refundDone.id })
    }
    return Order.findOneAndUpdate({ _id: order._id, status: "fulfilling" }, { status: "refunded", reason }, { returnDocument: "after" })
}

// ── watching an order, and collecting what it bought ─────────────────────────
router.get("/order/:id", userAuth, readLimit, async (req, res) => {
    try {
        if(!isId(req.params.id)) return answer(res, "gone", "No such order.")
        const order = await Order.findById(req.params.id).lean()
        if(!order || order.owner !== String(req.userId)) return answer(res, "gone", "No such order.")
        const wallet = (await Users.findById(req.userId, { wallet: 1 }).lean())?.wallet
        res.json({
            ok: true, orderId: String(order._id), status: order.status, reason: order.reason, method: order.method,
            skillName: order.skillName, rank: order.rank, message: order.status === "refunded" ? refundMessage(order) : "",
            walletCents: Math.max(0, Math.floor(wallet?.cents ?? 0)),
        })
    } catch(error){
        res.json({ ok: false, error: "server", message: "Couldn't check the order." })
    }
})

// the player closed the Stripe tab: stop the checkout. If they actually paid, the webhook still settles it.
router.post("/cancel", userAuth, buyLimit, async (req, res) => {
    try {
        const id = req.body?.orderId
        if(!isId(id)) return answer(res, "gone", "No such order.")
        const order = await Order.findById(id).lean()
        if(!order || order.owner !== String(req.userId) || order.method !== "card") return answer(res, "gone", "No such order.")
        if(order.status !== "pending") return res.json({ ok: true, status: order.status })
        try { await getStripe()?.checkout.sessions.expire(order.stripeSessionId) } catch(error){ /* already paid or expired - the webhook decides */ }
        const done = await Order.findOneAndUpdate({ _id: id, status: "pending" }, { status: "failed", reason: "cancelled" }, { returnDocument: "after" })
        res.json({ ok: true, status: done?.status ?? "paid" })
    } catch(error){
        res.json({ ok: false, error: "server", message: "Couldn't cancel that." })
    }
})

// tomes paid for and not yet in a bag
router.get("/deliveries", userAuth, readLimit, async (req, res) => {
    try {
        const orders = await Order.find({ owner: req.userId, status: "paid" }).sort({ paidAt: 1 }).limit(20).lean()
        res.json({ ok: true, deliveries: orders.map(o => ({ orderId: String(o._id), skillName: o.skillName, rank: o.rank, dn: `Tome of ${catalog.SKILLS.find(s => s.name === o.skillName)?.dn ?? o.skillName}` })) })
    } catch(error){
        res.json({ ok: false, error: "server", message: "Couldn't check for deliveries." })
    }
})
router.post("/delivered", userAuth, readLimit, async (req, res) => {
    try {
        const { orderId, itemId } = req.body ?? {}
        if(!isId(orderId)) return answer(res, "gone", "No such order.")
        const done = await Order.findOneAndUpdate({ _id: orderId, owner: String(req.userId), status: "paid" }, { status: "delivered", deliveredAt: new Date(), itemId: String(itemId ?? "").slice(0, 40) }, { returnDocument: "after" })
        // already delivered counts as delivered: the client only wants to stop asking
        const order = done ?? await Order.findOne({ _id: orderId, owner: String(req.userId) }).lean()
        if(!order || order.status !== "delivered") return answer(res, "gone", "No such order.")
        res.json({ ok: true })
    } catch(error){
        res.json({ ok: false, error: "server", message: "Couldn't record that." })
    }
})

// ── Stripe's word ────────────────────────────────────────────────────────────
// mounted with a RAW body (index.js) - the signature is over the exact bytes
router.post("/webhook", async (req, res) => {
    const stripe = getStripe(), secret = webhookSecret()
    if(!stripe || !secret) return res.status(503).json({ error: "not configured" })
    let event
    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], secret)
    } catch(error){
        console.warn("[shop] webhook with a bad signature from", clientIp(req))
        return res.status(400).json({ error: "bad signature" })
    }
    try {
        await handleEvent(event)
        res.json({ received: true })
    } catch(error){
        // Stripe will send it again
        console.error("[shop] webhook", event?.type, error)
        res.status(500).json({ error: "retry" })
    }
})

async function handleEvent(event){
    const object = event.data?.object
    switch(event.type){
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded": {
            if(object.payment_status !== "paid") return          // a delayed method that hasn't cleared yet
            const order = isId(object.metadata?.orderId) ? await Order.findById(object.metadata.orderId) : null
            if(!order || order.method !== "card" || order.stripeSessionId !== object.id){
                console.error("[shop] a paid session matches no order:", object.id)
                return
            }
            if(object.amount_total !== order.amountCents || String(object.currency).toUpperCase() !== order.currency){
                console.error(`[shop] AMOUNT MISMATCH on ${order._id}: Stripe ${object.amount_total} ${object.currency}, order ${order.amountCents} ${order.currency}`)
                await Order.updateOne({ _id: order._id }, { reason: "amount mismatch - review in Stripe" })
                return
            }
            await Order.updateOne({ _id: order._id, stripePaymentIntent: null }, { stripePaymentIntent: typeof object.payment_intent === "string" ? object.payment_intent : object.payment_intent?.id ?? null })
            await fulfil(order._id, { fromFailed: true })
            return
        }
        case "checkout.session.expired": {
            if(!isId(object.metadata?.orderId)) return
            await Order.updateOne({ _id: object.metadata.orderId, stripeSessionId: object.id, status: "pending" }, { status: "failed", reason: "expired" })
            return
        }
        case "charge.dispute.created": {
            // a chargeback: the order is marked, and the account is put on hold (no cash-outs, no VesselPay spending) until a person looks
            const intent = typeof object.payment_intent === "string" ? object.payment_intent : object.payment_intent?.id
            const order = intent ? await Order.findOne({ stripePaymentIntent: intent }) : null
            if(!order) return
            await Order.updateOne({ _id: order._id }, { disputed: true })
            await Users.updateOne({ _id: order.owner }, {
                $set: { "security.frozen": true, "security.frozenReason": `chargeback on market order ${order._id}` },
                $push: { "security.flags": { $each: [{ kind: "chargeback", order: String(order._id), at: Date.now() }], $slice: -50 } },
            })
            console.error(`[shop] CHARGEBACK on ${order._id} (account ${order.owner}) - account frozen`)
            return
        }
        case "charge.refunded": {
            const intent = typeof object.payment_intent === "string" ? object.payment_intent : object.payment_intent?.id
            if(!intent) return
            // refunded in Stripe's dashboard before the tome was collected: it must not be delivered
            await Order.updateOne({ stripePaymentIntent: intent, status: { $in: ["pending", "fulfilling", "paid"] } }, { status: "refunded", reason: "refunded" })
            return
        }
        default:
    }
}

// ── the pages Stripe sends the player back to - they prove nothing, the webhook does the work ─
const page = (title, line) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>html,body{height:100%;margin:0;background:radial-gradient(ellipse at 50% 40%,#2b1d0c,#0b0805);color:#f1e3c4;font-family:Georgia,serif;text-align:center}
main{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px}
h1{margin:0;font-size:clamp(26px,6vw,44px);letter-spacing:.18em;text-transform:uppercase;background:linear-gradient(180deg,#fff6d8,#f2c76a 50%,#a8701e);-webkit-background-clip:text;background-clip:text;color:transparent}
p{margin:0;max-width:30em;font-size:18px;opacity:.85;line-height:1.5}i{font-size:44px;color:#f2c76a}</style></head>
<body><main><i>&#10070;</i><h1>${title}</h1><p>${line}</p></main></body></html>`
router.get("/thanks", (req, res) => res.type("html").send(page("Payment received", "Thank you. Go back to the game - your tome is on its way to your bag and will appear in a moment. You can close this tab.")))
router.get("/cancelled", (req, res) => res.type("html").send(page("Checkout cancelled", "Nothing was charged. Go back to the game whenever you like.")))

// ── the sweeper: finishes what a crash left half way ─────────────────────────
async function sweep(){
    const now = Date.now()
    // stuck mid-fulfil
    for(const order of await Order.find({ status: "fulfilling", fulfillStartedAt: { $lt: new Date(now - STALE_FULFIL_MS) } }).limit(20).lean()){
        try { await fulfil(order._id) } catch(error){ console.warn("[shop] sweep couldn't finish", String(order._id), error.message) }
    }
    // a wallet order made but never finished: if the debit happened, finish it; if not, it never was
    for(const order of await Order.find({ method: "wallet", status: "pending", createdAt: { $lt: new Date(now - 2 * 60 * 1000) } }).limit(20).lean()){
        try {
            const debited = await Users.exists({ _id: order.owner, "wallet.shopOps": `d:${order._id}` })
            if(debited){ await Order.updateOne({ _id: order._id }, { debited: true }); await fulfil(order._id) }
            else await Order.updateOne({ _id: order._id, status: "pending" }, { status: "failed", reason: "abandoned" })
        } catch(error){ console.warn("[shop] sweep couldn't finish", String(order._id), error.message) }
    }
    // a card checkout nobody finished (Stripe's expiry event never reached us): let it go
    await Order.updateMany({ method: "card", status: "pending", createdAt: { $lt: new Date(now - HOLD_MS - 10 * 60 * 1000) } }, { status: "failed", reason: "expired" })
}
let sweeper = null
function startSweeper(){
    if(sweeper || process.env.SHOP_SWEEPER === "off") return
    sweeper = setInterval(() => sweep().catch(error => console.warn("[shop] sweep", error.message)), 3 * 60 * 1000)
    sweeper.unref()
    setTimeout(() => sweep().catch(() => {}), 30 * 1000).unref()
}

module.exports = router
module.exports.startSweeper = startSweeper
module.exports.sweep = sweep
module.exports.fulfil = fulfil
module.exports.handleEvent = handleEvent
