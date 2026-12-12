const { Schema, model } = require("mongoose")

// ── CLANS (routes/clanR.js, lib/clans.js; client/src/clans/) ─────────────────
// A band of characters under one banner. Founded at the guild by a character who
// holds at least one title; the founder leads it until they pass the lead on.
// Membership lives HERE, not on the character: a save (characterR's updateall)
// writes whatever the client sends, and a clan must not be something a client can
// write itself into.
//   name / nameKey   "Iron Wolves" / "iron wolves" - the key is what's unique
//   tag / tagKey     "IWLF" - 2-4 letters or digits, shown before members' names
//   crest            indexes into the client's clans/crest.js tables (lib/clans.js
//                    CREST_LIMITS keeps every one in range)
//   founder          who raised it, and the title they founded it under - kept as
//                    history when the lead passes on
//   members          role "leader" | "officer" | "member"; exactly one leader
//   pledges          characters asking to join (a clan that isn't open)
//   invites          characters the clan asked to join
//   open             anyone of minLvl may join at once, without a pledge
const memberSchema = new Schema({
    charId: { type: String, required: true },
    owner: { type: String, required: true },
    name: { type: String, required: true },
    role: { type: String, default: "member" },
    joinedAt: { type: Date, default: Date.now },
}, { _id: false })

const requestSchema = new Schema({
    charId: { type: String, required: true },
    owner: { type: String, required: true },
    name: { type: String, required: true },
    lvl: { type: Number, default: 1 },
    // an invitation's sender (their name)
    by: { type: String, default: "" },
    at: { type: Date, default: Date.now },
}, { _id: false })

const clanSchema = new Schema({
    name: { type: String, required: true },
    nameKey: { type: String, required: true, unique: true },
    tag: { type: String, required: true },
    tagKey: { type: String, required: true, unique: true },
    motto: { type: String, default: "" },
    crest: {
        shape: { type: Number, default: 0 },
        division: { type: Number, default: 0 },
        field: { type: Number, default: 0 },
        field2: { type: Number, default: 1 },
        charge: { type: Number, default: 0 },
        tint: { type: Number, default: 0 },
        metal: { type: Number, default: 0 },
    },
    founder: {
        charId: String,
        name: String,
        title: { titleId: String, dn: String },
    },
    members: { type: [memberSchema], default: [] },
    pledges: { type: [requestSchema], default: [] },
    invites: { type: [requestSchema], default: [] },
    open: { type: Boolean, default: false },
    minLvl: { type: Number, default: 1 },
    foundedAt: { type: Date, default: Date.now },
})
clanSchema.index({ "members.charId": 1 })
clanSchema.index({ "members.name": 1 })
clanSchema.index({ "pledges.charId": 1 })
clanSchema.index({ "invites.charId": 1 })

module.exports = model("clan", clanSchema)
