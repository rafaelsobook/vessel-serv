const router = require("express").Router()
const mongoose = require("mongoose")

const Clan = require("../models/clanM.js")
const Character = require("../models/charDetM.js")
const { userAuth: auth, rateLimit } = require("../lib/guard.js")
const C = require("../lib/clans.js")

// ── CLANS (client/src/clans/) ────────────────────────────────────────────────
// Founded at the guild by a character who holds at least one title. Every route
// acts as the token's own character (one per account - characterR's GET /:id finds
// it the same way), so nothing here takes a character id from the client; other
// characters are named by name (unique - characterR's /save), and nothing sent back
// carries an owner or a character _id.
//   GET   /clans/mine      my clan (roster; pledges + invitations for its officers),
//                          the clans that invited me, the ones I pledged to
//   GET   /clans/list      every clan, strongest first (renown)
//   GET   /clans/check     ?name= &tag= - free, taken, or not allowed
//   GET   /clans/card/:id  one clan as anyone sees it (the world's "a clan has risen")
//   POST  /clans/tags      { names: [] } - the clan of each (nameplates, chat)
//   POST  /clans/found     { name, tag, motto, crest, open, minLvl, titleId }
//   PATCH /clans/act       { action, ... } - pledge, unpledge, answer, leave, disband,
//                          accept, decline, invite, uninvite, kick, promote, demote,
//                          lead, edit
// Every write answers with what /mine would, so the client draws from one shape.

const MAX_PLEDGES = 3          // a character's pledges out at once
const MAX_INVITES = 20         // a clan's invitations out at once
const ROLE_ORDER = { leader: 0, officer: 1, member: 2 }

// a write at a time per account - two taps can't found two clans
const busy = new Set()
const writeLimit = rateLimit({ windowMs: 60000, max: 40, keyOf: req => `clan:${req.userId}`, answer: { ok: false, reason: "toomany" } })
const fail = (res, error) => res.json({ ok: false, reason: "error", error: String(error?.message ?? error) })
const myCharacter = req => Character.findOne({ owner: req.userId })
const sameName = (a, b) => C.nameKeyOf(a) === C.nameKeyOf(b)
const validId = id => mongoose.isValidObjectId(String(id ?? ""))

// ── what the client is sent ──────────────────────────────────────────────────
function rowOf(character, extra = {}){
    return {
        name: character.name,
        lvl: character.lvl ?? 1,
        vessel: C.vesselOf(character),
        rank: C.rankOf(character),
        titles: C.titlesOf(character),
        renown: C.renownOf(character),
        ...extra,
    }
}

// my clan as its members see it
async function fullOf(clan, charId, role){
    const officer = role === "leader" || role === "officer"
    const ids = clan.members.map(m => m.charId).concat(officer ? clan.pledges.map(p => p.charId) : [])
    const chars = ids.length ? await Character.find({ _id: { $in: ids } }, C.MEMBER_FIELDS).lean() : []
    const byId = new Map(chars.map(c => [String(c._id), c]))
    const roster = clan.members.filter(m => byId.has(m.charId)).map(m => rowOf(byId.get(m.charId), {
        name: m.name, role: m.role, joinedAt: m.joinedAt, isMe: m.charId === charId,
    })).sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || b.renown - a.renown)
    const standings = await C.getStandings()
    const placed = standings.find(s => s.id === String(clan._id))
    const renown = roster.reduce((sum, m) => sum + m.renown, 0)
    const titles = roster.reduce((sum, m) => sum + m.titles.length, 0)
    return {
        ...C.cardOf(clan, { members: roster.length, renown, titles, place: placed?.place ?? standings.length + 1 }),
        roster,
        pledges: officer ? clan.pledges.filter(p => byId.has(p.charId)).map(p => rowOf(byId.get(p.charId), { name: p.name, at: p.at })) : [],
        invites: officer ? clan.invites.map(i => ({ name: i.name, lvl: i.lvl ?? 1, by: i.by ?? "", at: i.at })) : [],
    }
}

async function minePayload(me){
    const charId = String(me._id)
    const titles = C.titlesOf(me)
    const clan = await C.clanOfChar(charId)
    // a clan nobody leads (it shouldn't happen) is given one
    if(clan && !clan.members.some(m => m.role === "leader")){
        const heir = C.nextLeader(clan.members)
        if(heir){ heir.role = "leader"; await clan.save(); C.invalidate() }
    }
    const role = clan?.members.find(m => m.charId === charId)?.role ?? null
    const standings = await C.getStandings()
    const asked = clan ? [] : await Clan.find({ "invites.charId": charId }).lean()
    const pledgedTo = clan ? [] : await Clan.find({ "pledges.charId": charId }, { _id: 1 }).lean()
    return {
        me: { name: me.name, lvl: me.lvl ?? 1, titles, canFound: !clan && titles.length > 0 },
        clan: clan ? await fullOf(clan, charId, role) : null,
        role,
        invites: asked.map(c => {
            const invite = c.invites.find(i => i.charId === charId)
            const card = standings.find(s => s.id === String(c._id)) ?? C.cardOf(c)
            return { ...card, by: invite?.by ?? "", at: invite?.at ?? null }
        }),
        pledged: pledgedTo.map(c => String(c._id)),
        clans: standings.length,
        cap: C.CLAN_CAP,
    }
}

// ── reading ──────────────────────────────────────────────────────────────────
router.get("/mine", auth, async (req, res) => {
    try {
        const me = await myCharacter(req)
        if(!me) return res.json({ ok: false, reason: "nochar" })
        res.json({ ok: true, ...(await minePayload(me)) })
    } catch(error){ fail(res, error) }
})

router.get("/list", auth, async (req, res) => {
    try {
        const clans = await C.getStandings()
        res.json({ ok: true, clans, total: clans.length, cap: C.CLAN_CAP })
    } catch(error){ fail(res, error) }
})

router.get("/check", auth, async (req, res) => {
    try {
        const out = { ok: true }
        if(req.query.name !== undefined){
            const name = C.cleanName(req.query.name)
            out.name = !name ? "bad" : C.isReservedName(name) ? "reserved" : (await Clan.exists({ nameKey: C.nameKeyOf(name) })) ? "taken" : "ok"
        }
        if(req.query.tag !== undefined){
            const tag = C.cleanTag(req.query.tag)
            out.tag = !tag ? "bad" : C.isReservedTag(tag) ? "reserved" : (await Clan.exists({ tagKey: tag })) ? "taken" : "ok"
        }
        res.json(out)
    } catch(error){ fail(res, error) }
})

router.get("/card/:id", auth, async (req, res) => {
    try {
        if(!validId(req.params.id)) return res.json({ ok: false, reason: "notfound" })
        const standings = await C.getStandings()
        let card = standings.find(s => s.id === String(req.params.id))
        if(!card){
            const clan = await Clan.findById(req.params.id).lean()
            if(!clan) return res.json({ ok: false, reason: "notfound" })
            card = C.cardOf(clan, { members: clan.members.length, place: standings.length + 1 })
        }
        res.json({ ok: true, clan: card })
    } catch(error){ fail(res, error) }
})

// { names: ["Ayla", ...] } -> { tags: { Ayla: { id, tag, name, crest } | null } }
router.post("/tags", auth, async (req, res) => {
    try {
        const names = (Array.isArray(req.body?.names) ? req.body.names : [])
            .filter(n => typeof n === "string" && n.trim() && n.length <= 40).slice(0, 40)
        const index = await C.getTagIndex()
        const tags = {}
        names.forEach(name => { tags[name] = index.get(C.nameKeyOf(name)) ?? null })
        res.json({ ok: true, tags })
    } catch(error){ fail(res, error) }
})

// ── founding ─────────────────────────────────────────────────────────────────
// only someone who holds a title is worthy of a banner of their own
router.post("/found", auth, writeLimit, async (req, res) => {
    const key = String(req.userId)
    if(busy.has(key)) return res.json({ ok: false, reason: "busy" })
    busy.add(key)
    try {
        const me = await myCharacter(req)
        if(!me) return res.json({ ok: false, reason: "nochar" })
        const titles = C.titlesOf(me)
        if(!titles.length) return res.json({ ok: false, reason: "notitle" })
        const charId = String(me._id)
        if(await C.clanOfChar(charId)) return res.json({ ok: false, reason: "inclan" })

        const body = req.body ?? {}
        const name = C.cleanName(body.name)
        if(!name) return res.json({ ok: false, reason: "badname" })
        if(C.isReservedName(name)) return res.json({ ok: false, reason: "reservedname" })
        const tag = C.cleanTag(body.tag)
        if(!tag) return res.json({ ok: false, reason: "badtag" })
        if(C.isReservedTag(tag)) return res.json({ ok: false, reason: "reservedtag" })
        const nameKey = C.nameKeyOf(name)
        if(await Clan.exists({ nameKey })) return res.json({ ok: false, reason: "nametaken" })
        if(await Clan.exists({ tagKey: tag })) return res.json({ ok: false, reason: "tagtaken" })

        // the title it's founded under - one of theirs, the first if they named none
        const title = titles.find(t => t.titleId && t.titleId === String(body.titleId ?? "")) ?? titles[0]
        const clan = new Clan({
            name, nameKey, tag, tagKey: tag,
            motto: C.cleanMotto(body.motto),
            crest: C.cleanCrest(body.crest),
            founder: { charId, name: me.name, title },
            members: [{ charId, owner: String(me.owner), name: me.name, role: "leader", joinedAt: new Date() }],
            open: !!body.open,
            minLvl: C.cleanMinLvl(body.minLvl),
            foundedAt: new Date(),
        })
        try {
            await clan.save()
        } catch(error){
            // the unique keys caught a name or tag taken in the same instant
            if(error?.code === 11000) return res.json({ ok: false, reason: String(error.message).includes("tagKey") ? "tagtaken" : "nametaken" })
            throw error
        }
        // a founder is nobody else's: their pledges and invitations elsewhere are withdrawn
        await Clan.updateMany({ _id: { $ne: clan._id } }, { $pull: { pledges: { charId }, invites: { charId } } })
        C.invalidate()
        res.json({ ok: true, did: "founded", ...(await minePayload(me)) })
    } catch(error){
        fail(res, error)
    } finally {
        busy.delete(key)
    }
})

// ── everything else ──────────────────────────────────────────────────────────
// sworn in: only if they aren't already and there's still room - the check and
// the write are one operation. Sworn to one clan, so every other pledge and
// invitation of theirs is withdrawn.
async function join(clan, character){
    const charId = String(character._id)
    const member = { charId, owner: String(character.owner), name: character.name, role: "member", joinedAt: new Date() }
    const done = await Clan.findOneAndUpdate(
        { _id: clan._id, "members.charId": { $ne: charId }, [`members.${C.CLAN_CAP - 1}`]: { $exists: false } },
        { $push: { members: member }, $pull: { pledges: { charId }, invites: { charId } } },
        { returnDocument: "after" },
    )
    if(!done) return { reason: "full" }
    await Clan.updateMany({ _id: { $ne: clan._id } }, { $pull: { pledges: { charId }, invites: { charId } } })
    return { changed: true, did: "joined", who: character.name, clanId: String(clan._id) }
}

async function act(me, body){
    const charId = String(me._id)
    const action = String(body.action ?? "")
    const mine = await C.clanOfChar(charId)
    const myRole = mine?.members.find(m => m.charId === charId)?.role ?? null
    const officer = myRole === "leader" || myRole === "officer"
    const named = C.squeeze(body.name)
    const clanId = String(body.clanId ?? "")

    switch(action){
    case "pledge": {
        if(mine) return { reason: "inclan" }
        if(!validId(clanId)) return { reason: "notfound" }
        const clan = await Clan.findById(clanId)
        if(!clan) return { reason: "notfound" }
        if(clan.members.length >= C.CLAN_CAP) return { reason: "full" }
        if((me.lvl ?? 1) < (clan.minLvl ?? 1)) return { reason: "lowlvl" }
        // an open clan, or one that already asked for them: straight in
        if(clan.open || clan.invites.some(i => i.charId === charId)) return join(clan, me)
        if(clan.pledges.some(p => p.charId === charId)) return { reason: "already" }
        if(await Clan.countDocuments({ "pledges.charId": charId }) >= MAX_PLEDGES) return { reason: "toomanypledges" }
        await Clan.updateOne({ _id: clan._id, "pledges.charId": { $ne: charId } },
            { $push: { pledges: { charId, owner: String(me.owner), name: me.name, lvl: me.lvl ?? 1, at: new Date() } } })
        return { changed: true, did: "pledged", clanId }
    }
    case "unpledge": {
        if(!validId(clanId)) return { reason: "notfound" }
        await Clan.updateOne({ _id: clanId }, { $pull: { pledges: { charId } } })
        return { changed: true, did: "unpledged", clanId }
    }
    // an invitation: yes or no
    case "answer": {
        if(mine) return { reason: "inclan" }
        if(!validId(clanId)) return { reason: "notfound" }
        const clan = await Clan.findOne({ _id: clanId, "invites.charId": charId })
        if(!clan) return { reason: "notfound" }
        if(!body.accept){
            await Clan.updateOne({ _id: clan._id }, { $pull: { invites: { charId } } })
            return { changed: true, did: "refused", clanId }
        }
        if(clan.members.length >= C.CLAN_CAP) return { reason: "full" }
        return join(clan, me)
    }
    case "leave": {
        if(!mine) return { reason: "noclan" }
        if(myRole === "leader"){
            // a leader passes the banner on first - or, alone, takes it down
            if(mine.members.length > 1) return { reason: "mustpass" }
            await Clan.deleteOne({ _id: mine._id })
            return { changed: true, did: "disbanded" }
        }
        await Clan.updateOne({ _id: mine._id }, { $pull: { members: { charId } } })
        return { changed: true, did: "left" }
    }
    case "disband": {
        if(myRole !== "leader") return { reason: "notleader" }
        await Clan.deleteOne({ _id: mine._id })
        return { changed: true, did: "disbanded" }
    }
    }

    // the rest are the clan's own business
    if(!mine) return { reason: "noclan" }
    switch(action){
    case "accept":
    case "decline": {
        if(!officer) return { reason: "notofficer" }
        const pledge = mine.pledges.find(p => sameName(p.name, named))
        if(!pledge) return { reason: "notfound" }
        const withdraw = () => Clan.updateOne({ _id: mine._id }, { $pull: { pledges: { charId: pledge.charId } } })
        if(action === "decline"){ await withdraw(); return { changed: true, did: "declined", who: pledge.name } }
        const them = await Character.findById(pledge.charId)
        if(!them){ await withdraw(); return { changed: true, reason: "gone" } }
        if(await C.clanOfChar(pledge.charId)){ await withdraw(); return { changed: true, reason: "theyinclan" } }
        if(mine.members.length >= C.CLAN_CAP) return { reason: "full" }
        return join(mine, them)
    }
    case "invite": {
        if(!officer) return { reason: "notofficer" }
        if(mine.members.length >= C.CLAN_CAP) return { reason: "full" }
        if(!named) return { reason: "nosuch" }
        const them = await Character.findOne({ name: named })
            ?? await Character.findOne({ name: { $regex: `^${named.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } })
        if(!them) return { reason: "nosuch" }
        const theirId = String(them._id)
        if(theirId === charId || await C.clanOfChar(theirId)) return { reason: "theyinclan" }
        // they already pledged to us: a yes from both sides
        if(mine.pledges.some(p => p.charId === theirId)) return join(mine, them)
        if(mine.invites.some(i => i.charId === theirId)) return { reason: "already" }
        if(mine.invites.length >= MAX_INVITES) return { reason: "toomanyinvites" }
        await Clan.updateOne({ _id: mine._id, "invites.charId": { $ne: theirId } },
            { $push: { invites: { charId: theirId, owner: String(them.owner), name: them.name, lvl: them.lvl ?? 1, by: me.name, at: new Date() } } })
        return { changed: true, did: "invited", who: them.name }
    }
    case "uninvite": {
        if(!officer) return { reason: "notofficer" }
        const invite = mine.invites.find(i => sameName(i.name, named))
        if(!invite) return { reason: "notfound" }
        await Clan.updateOne({ _id: mine._id }, { $pull: { invites: { charId: invite.charId } } })
        return { changed: true, did: "uninvited", who: invite.name }
    }
    case "kick": {
        if(!officer) return { reason: "notofficer" }
        const member = mine.members.find(m => sameName(m.name, named))
        if(!member || member.charId === charId) return { reason: "notfound" }
        // an officer sends away plain members only
        if(myRole !== "leader" && member.role !== "member") return { reason: "notleader" }
        await Clan.updateOne({ _id: mine._id }, { $pull: { members: { charId: member.charId } } })
        return { changed: true, did: "kicked", who: member.name }
    }
    case "promote":
    case "demote":
    case "lead": {
        if(myRole !== "leader") return { reason: "notleader" }
        const member = mine.members.find(m => sameName(m.name, named))
        if(!member || member.charId === charId) return { reason: "notfound" }
        if(action === "promote") member.role = "officer"
        if(action === "demote") member.role = "member"
        if(action === "lead"){
            member.role = "leader"
            mine.members.find(m => m.charId === charId).role = "officer"
        }
        await mine.save()
        return { changed: true, did: action === "lead" ? "passed" : `${action}d`, who: member.name }
    }
    case "edit": {
        if(myRole !== "leader") return { reason: "notleader" }
        if(body.motto !== undefined) mine.motto = C.cleanMotto(body.motto)
        if(body.crest !== undefined) mine.crest = C.cleanCrest(body.crest)
        if(body.open !== undefined) mine.open = !!body.open
        if(body.minLvl !== undefined) mine.minLvl = C.cleanMinLvl(body.minLvl)
        await mine.save()
        return { changed: true, did: "edited" }
    }
    }
    return { reason: "badaction" }
}

router.patch("/act", auth, writeLimit, async (req, res) => {
    const key = String(req.userId)
    if(busy.has(key)) return res.json({ ok: false, reason: "busy" })
    busy.add(key)
    try {
        const me = await myCharacter(req)
        if(!me) return res.json({ ok: false, reason: "nochar" })
        const result = await act(me, req.body ?? {})
        if(result.changed) C.invalidate()
        res.json({ ok: !result.reason, reason: result.reason ?? null, did: result.did ?? null, who: result.who ?? null, ...(await minePayload(me)) })
    } catch(error){
        fail(res, error)
    } finally {
        busy.delete(key)
    }
})

module.exports = router
