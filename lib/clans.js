const Clan = require("../models/clanM.js")
const Character = require("../models/charDetM.js")

// ── CLANS: the rules routes/clanR.js and routes/characterR.js share ──────────
// The client's copies of these live in client/src/clans/clanRules.js and
// client/src/clans/crest.js - keep the numbers the same on both sides.

const CLAN_CAP = 30                 // members, leader included
const MOTTO_MAX = 64
const NAME_MIN = 3, NAME_MAX = 22
const MAX_LVL_GATE = 200
// a clan's renown: the sum of its members' (the Hall of Legends' own measure,
// characterR.js - a level is worth this many metres travelled)
const RENOWN_PER_LEVEL = 200
// how many of each crest part there are (client/src/clans/crest.js SHAPES,
// DIVISIONS, TINCTURES, CHARGES, METALS)
const CREST_LIMITS = { shape: 6, division: 16, field: 12, field2: 12, charge: 24, tint: 12, metal: 4 }
const RANK_LABELS = ["f", "e", "d", "c", "b", "a", "s"]

// names and tags nobody may take - they'd read as the game's own staff
const RESERVED_TAGS = new Set(["GM", "GMS", "ADM", "ADMN", "MOD", "MODS", "DEV", "DEVS", "SYS", "STAF", "VP", "NPC", "BOT"])
const RESERVED_WORDS = ["admin", "moderator", "gamemaster", "game master", "official", "developer", "staff"]

// ── names, tags, mottos, crests ──────────────────────────────────────────────
const squeeze = text => String(text ?? "").normalize("NFC").replace(/\s+/g, " ").trim()
// what makes two names the same name: case and spacing
const nameKeyOf = name => squeeze(name).toLowerCase()

// letters (any alphabet), digits, spaces, apostrophes and hyphens; starts and
// ends on a letter or digit; at least two letters
function cleanName(raw){
    const name = squeeze(raw)
    if(name.length < NAME_MIN || name.length > NAME_MAX) return null
    if(!/^[\p{L}\p{N}][\p{L}\p{N} '\-]*[\p{L}\p{N}]$/u.test(name)) return null
    if((name.match(/\p{L}/gu) ?? []).length < 2) return null
    if(/['\-]{2,}| ['\-]|['\-] /.test(name)) return null
    return name
}
function cleanTag(raw){
    const tag = String(raw ?? "").trim().toUpperCase()
    return /^[A-Z0-9]{2,4}$/.test(tag) ? tag : null
}
const isReservedName = name => {
    const key = nameKeyOf(name)
    return RESERVED_WORDS.some(word => key.includes(word))
}
const isReservedTag = tag => RESERVED_TAGS.has(tag)
// control characters, zero-width marks, line/paragraph separators and direction overrides -
// nothing a motto needs, and the last ones can turn a line of text around
const invisible = code => code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f)
    || (code >= 0x2028 && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff
// any printable text, one line - the client sets it as text, never as markup
function cleanMotto(raw){
    const text = [...String(raw ?? "")].filter(ch => !invisible(ch.codePointAt(0))).join("")
    return squeeze(text).slice(0, MOTTO_MAX)
}
function cleanCrest(raw){
    const crest = {}
    Object.entries(CREST_LIMITS).forEach(([key, count]) => {
        const n = Math.floor(Number(raw?.[key]))
        crest[key] = Number.isFinite(n) && n >= 0 && n < count ? n : 0
    })
    // the two fields can't be one colour - the division would vanish
    if(crest.field2 === crest.field) crest.field2 = (crest.field + 1) % CREST_LIMITS.field2
    return crest
}
function cleanMinLvl(raw){
    const n = Math.floor(Number(raw))
    return Number.isFinite(n) ? Math.max(1, Math.min(MAX_LVL_GATE, n)) : 1
}

// ── what a character brings ──────────────────────────────────────────────────
const titlesOf = character => (Array.isArray(character?.titles) ? character.titles : [])
    .filter(t => t && (t.titleId || t.dn))
    .map(t => ({ titleId: String(t.titleId ?? ""), dn: String(t.dn ?? "") }))
const renownOf = character => (character?.lvl ?? 1) * RENOWN_PER_LEVEL + Math.floor(character?.maxDistanceTraveled ?? 0)
function rankOf(character){
    const n = character?.rank?.rankNumber
    if(Number.isFinite(n)) return RANK_LABELS[Math.max(0, Math.min(RANK_LABELS.length - 1, n))]
    const label = String(character?.rank?.rankLabel ?? "").toLowerCase()
    return RANK_LABELS.includes(label) ? label : "f"
}
const VESSEL_IDS = ["puppet", "doll", "skeleton", "treebody"]
const vesselOf = c => VESSEL_IDS.includes(c?.vessel) ? c.vessel : c?.gender === "female" ? "doll" : "puppet"
// what the roster shows of a character - never its owner or _id
const MEMBER_FIELDS = { name: 1, lvl: 1, maxDistanceTraveled: 1, titles: 1, rank: 1, vessel: 1, gender: 1 }

// ── caches ───────────────────────────────────────────────────────────────────
// the standings (every clan, its renown) and the tag of every member by name
// (nameplates and chat): rebuilt at most every CACHE_MS, and at once after any
// change to a clan (invalidate)
const CACHE_MS = 30000
let standings = { at: 0, list: null }
let tagIndex = { at: 0, map: null }
function invalidate(){
    standings = { at: 0, list: null }
    tagIndex = { at: 0, map: null }
}

const crestOf = clan => cleanCrest(clan?.crest ?? {})
// a clan as anyone may see it
function cardOf(clan, stats = {}){
    return {
        id: String(clan._id),
        name: clan.name,
        tag: clan.tag,
        motto: clan.motto ?? "",
        crest: crestOf(clan),
        founder: { name: clan.founder?.name ?? "", title: clan.founder?.title?.dn ? { titleId: clan.founder.title.titleId ?? "", dn: clan.founder.title.dn } : null },
        leader: (clan.members ?? []).find(m => m.role === "leader")?.name ?? clan.founder?.name ?? "",
        members: stats.members ?? (clan.members ?? []).length,
        renown: stats.renown ?? 0,
        titles: stats.titles ?? 0,
        open: !!clan.open,
        minLvl: clan.minLvl ?? 1,
        foundedAt: clan.foundedAt,
        place: stats.place ?? 0,
        cap: CLAN_CAP,
    }
}
// what goes over a member's head
const briefOf = clan => ({ id: String(clan._id), tag: clan.tag, name: clan.name, crest: crestOf(clan) })

// every clan, strongest first, with each one's renown and titles - and any
// member whose character is gone (died for good) dropped on the way
async function getStandings(){
    const now = Date.now()
    if(standings.list && now - standings.at < CACHE_MS) return standings.list
    const clans = await Clan.find({}).lean()
    const ids = [...new Set(clans.flatMap(c => (c.members ?? []).map(m => m.charId)))]
    const chars = ids.length ? await Character.find({ _id: { $in: ids } }, MEMBER_FIELDS).lean() : []
    const byId = new Map(chars.map(c => [String(c._id), c]))
    const gone = []
    const list = clans.map(clan => {
        let renown = 0, titles = 0, members = 0
        ;(clan.members ?? []).forEach(m => {
            const c = byId.get(m.charId)
            if(!c){ gone.push(m.charId); return }
            members++
            renown += renownOf(c)
            titles += titlesOf(c).length
        })
        return { clan, renown, titles, members }
    }).filter(row => row.members > 0)
    list.sort((a, b) => b.renown - a.renown || b.members - a.members || new Date(a.clan.foundedAt) - new Date(b.clan.foundedAt))
    const cards = list.map((row, i) => cardOf(row.clan, { ...row, place: i + 1 }))
    standings = { at: now, list: cards }
    // tidied after the answer - the next look has them gone
    if(gone.length) setTimeout(() => gone.forEach(id => dropCharacter(id).catch(() => {})), 0)
    return cards
}

async function getTagIndex(){
    const now = Date.now()
    if(tagIndex.map && now - tagIndex.at < CACHE_MS) return tagIndex.map
    const clans = await Clan.find({}, { name: 1, tag: 1, crest: 1, "members.name": 1 }).lean()
    const map = new Map()
    clans.forEach(clan => {
        const brief = briefOf(clan)
        ;(clan.members ?? []).forEach(m => map.set(nameKeyOf(m.name), brief))
    })
    tagIndex = { at: now, map }
    return map
}

// ── membership ───────────────────────────────────────────────────────────────
const clanOfChar = charId => Clan.findOne({ "members.charId": String(charId) })

// whoever leads next when the leader goes: the longest-sworn officer, else the
// longest-sworn member
function nextLeader(members){
    const byAge = [...members].sort((a, b) => new Date(a.joinedAt) - new Date(b.joinedAt))
    return byAge.find(m => m.role === "officer") ?? byAge[0] ?? null
}

// a character gone for good (characterR.js's deletes) - out of its clan, its
// pledges and invitations withdrawn. A leader's lead passes on; a clan left
// with nobody is gone too.
async function dropCharacter(charId){
    charId = String(charId ?? "")
    if(!charId) return
    await Clan.updateMany({ $or: [{ "pledges.charId": charId }, { "invites.charId": charId }] }, { $pull: { pledges: { charId }, invites: { charId } } })
    const clan = await clanOfChar(charId)
    if(!clan){ invalidate(); return }
    const leaving = clan.members.find(m => m.charId === charId)
    const rest = clan.members.filter(m => m.charId !== charId)
    if(!rest.length){
        await Clan.deleteOne({ _id: clan._id })
        invalidate()
        return
    }
    if(leaving?.role === "leader" && !rest.some(m => m.role === "leader")){
        const heir = nextLeader(rest)
        if(heir) heir.role = "leader"
    }
    clan.members = rest
    await clan.save()
    invalidate()
}

module.exports = {
    CLAN_CAP, MOTTO_MAX, CREST_LIMITS, RENOWN_PER_LEVEL, MEMBER_FIELDS,
    squeeze, nameKeyOf, cleanName, cleanTag, cleanMotto, cleanCrest, cleanMinLvl, isReservedName, isReservedTag,
    titlesOf, renownOf, rankOf, vesselOf,
    invalidate, cardOf, briefOf, getStandings, getTagIndex,
    clanOfChar, nextLeader, dropCharacter,
}
