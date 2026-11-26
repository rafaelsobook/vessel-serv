const { Schema, model } = require("mongoose")

// A purchase from the Vessel Market (routes/shopR.js, client/src/shop/). One document per attempt.
//
//   pending    made; a card order waits for Stripe's word, a wallet order for its debit
//   fulfilling the money is secured; a Legendary copy is being taken from tcp (or given back). Stuck here
//              (a crash) it is resumed by the sweeper in routes/shopR.js - every step is safe to repeat
//   paid       the money is ours and the tome is owed - the client collects it (delivered false)
//   delivered  the client put it in a bag and said so
//   failed     never paid (wallet too low, the checkout expired or was abandoned)
//   refunded   the money went back (a Legendary copy ran out between paying and fulfilling,
//              or Stripe refunded it)
//
// Only the server ever writes this. The price, the skill and the owner come from the server's own
// catalog and the login token - never from what the client says.
const shopOrderSchema = new Schema({
    owner: { type: String, required: true, index: true },            // the user's _id
    characterId: { type: String, default: "" },                      // the hero that was shopping
    day: { type: Number, required: true },                           // the shop day (lib/shopCatalog.js)
    sku: { type: String, required: true },                           // "<day>:<skillName>"
    skillName: { type: String, required: true },
    rank: { type: Number, required: true },                          // 2 High, 3 Legendary
    amountCents: { type: Number, required: true },
    currency: { type: String, default: "CAD" },
    method: { type: String, enum: ["wallet", "card"], required: true },
    status: { type: String, enum: ["pending", "fulfilling", "paid", "delivered", "failed", "refunded"], default: "pending", index: true },
    reason: { type: String, default: "" },                           // why it failed / was refunded - the player sees it
    // card orders: Stripe's ids. The session id is unique, so one Checkout can never fund two orders
    stripeSessionId: { type: String, default: null },
    stripePaymentIntent: { type: String, default: null },
    stripeRefundId: { type: String, default: null },
    checkoutUrl: { type: String, default: "" },                      // where the player pays (Stripe's hosted page)
    fulfillStartedAt: { type: Date, default: null },
    // wallet orders: the debit really happened (so a failure knows to give it back)
    debited: { type: Boolean, default: false },
    // a Legendary copy was taken from tcp's limited pool for this order
    copyTaken: { type: Boolean, default: false },
    itemId: { type: String, default: "" },                           // the tome's id in the player's bag
    paidAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    disputed: { type: Boolean, default: false },                     // a chargeback was opened
    ip: { type: String, default: "" },
}, { timestamps: true })

shopOrderSchema.index({ stripeSessionId: 1 }, { unique: true, partialFilterExpression: { stripeSessionId: { $type: "string" } } })
shopOrderSchema.index({ owner: 1, day: 1 })

module.exports = model("ShopOrder", shopOrderSchema)
