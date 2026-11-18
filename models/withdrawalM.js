const { Schema, model } = require("mongoose")

// A VesselPay withdrawal request (routes/payoutR.js). The money leaves the
// account's wallet (userM.js) the moment it's asked for - into wallet.held - so it can't
// be spent twice while it waits. An admin then pays it by hand through PayPal and
// marks it paid (it leaves `held` for good), or rejects it: refunded back into the
// wallet, or voided when the money was cheated (tcp's master control, adminR.js).
const withdrawalSchema = new Schema({
    owner: { type: String, required: true, index: true },          // the user's _id
    characterId: { type: String, required: true },
    characterName: { type: String, default: "" },
    username: { type: String, default: "" },
    amountCents: { type: Number, required: true },
    currency: { type: String, default: "CAD" },
    // where to send it - a PayPal email or a phone number, and the name on that PayPal
    method: { type: String, enum: ["email", "phone"], required: true },
    paypal: { type: String, required: true },
    paypalName: { type: String, default: "" },
    discord: { type: Object, default: null },                     // a copy of user.discord at the time
    status: { type: String, enum: ["pending", "paid", "rejected"], default: "pending", index: true },
    // a rejection gave the money back (true) or voided it (false)
    refunded: { type: Boolean, default: false },
    reason: { type: String, default: "" },                        // why it was rejected - the player sees it
    txnId: { type: String, default: "" },                         // PayPal's transaction id, once paid
    note: { type: String, default: "" },                          // the admin's own note
    decidedAt: { type: Date, default: null },
    decidedBy: { type: String, default: "" },                     // the admin's address
    // what the account looked like when it asked - for the review
    ip: { type: String, default: "" },
    accountCreatedAt: { type: Date, default: null },
    wasGuest: { type: Boolean, default: false },
    walletAtRequest: { type: Object, default: null },             // earned, kills, lucky...
    flagsAtRequest: { type: Array, default: [] },
}, { timestamps: true })

module.exports = model("Withdrawal", withdrawalSchema)
