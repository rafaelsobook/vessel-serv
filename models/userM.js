const mongoose = require('mongoose')
const {Schema, model} = mongoose;

const userSchema = new Schema({
    username: String,
    password: String,
    isAdmin: { type: Boolean, default: false},
    // made by "Play as Guest" (userR.js /guest) - no form, a Guest##### name and
    // a random secret kept on the player's device. /claim turns it into a
    // normal account (their own username/password) and clears this
    isGuest: { type: Boolean, default: false},
    // VESSELPAY - real CAD cents earned by killing monsters, on the ACCOUNT, so a
    // character's death (permadeath deletes it) never takes the money with it:
    // { cents, held, paidCents, voidedCents, earnedCents, kills, best, lucky, day, dayCents,
    //   recent: [{ n, c, l, t }] }. Written only by the server: tcp credits kills
    // (routes/adminR.js /wallets/credit), a withdrawal moves cents into `held`
    wallet: { type: Object, default: {} },
    // VESSELPAY WITHDRAWALS (routes/payoutR.js) - the Discord account behind a payout:
    // { id, username, inGuild, verifiedAt, method: "oauth" | "manual" }. "oauth" was
    // checked against the guild through Discord itself; "manual" is only what the player typed
    discord: { type: Object, default: null },
    // REGISTERED PLAYER (the user, 2026-11-18): asked for from the VesselPay card (through tcp), granted
    // by an admin on tcp's Players tab - and with it a player ID tcp makes, unique, "VP-XXXX-XXXX".
    // status "none" | "requesting" | "registered"
    registration: {
        status: { type: String, default: "none" },
        playerId: { type: String, default: null },
        requestedAt: { type: Date, default: null },
        registeredAt: { type: Date, default: null },
    },
    // what an admin did to the account (tcp's master control, routes/adminR.js):
    //   banned  can't log in or join the world
    //   frozen  plays, but earns nothing and can't withdraw
    //   flags   anti-cheat notes tcp reported, newest last (kept to the last 50)
    security: {
        banned: { type: Boolean, default: false },
        bannedReason: { type: String, default: "" },
        bannedAt: { type: Date, default: null },
        frozen: { type: Boolean, default: false },
        frozenReason: { type: String, default: "" },
        flags: { type: Array, default: [] },
    },
},
    {timestamps: true}
)

module.exports = UzerModel = model("Users", userSchema)