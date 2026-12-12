const router = require("express").Router()
const bcrypt = require("bcrypt")
const jwt = require("jsonwebtoken")
require("dotenv").config()

const Users = require("../models/userM.js")
const Character = require("../models/charDetM.js")
// the vessels a character can be (client/src/charactersystem/vessels.js's VESSELS)
const VESSEL_IDS = ["puppet", "doll", "skeleton", "treebody"]

const { userAuth: auth, adminAuth } = require("../lib/guard.js")
const { forfeit } = require("../lib/wallet.js")
// a character gone for good leaves its clan (lib/clans.js) - a leader's lead passes on
const { dropCharacter: leaveClan } = require("../lib/clans.js")

// SECURITY (2026-11-18): every route that names a character checks it's the
// token's own (ownCharacter) - before, any logged-in player could rewrite, read
// or delete anyone's. And a save never writes what only the server may change
// (SERVER_FIELDS): the VesselPay wallet is real money now, credited by tcp alone.
// recalls / lastDeathId: how many deaths the guild's crystal has pulled this character back
// from (PATCH /died/:id) - a save that could write it could reset the count
const SERVER_FIELDS = ["_id", "owner", "wallet", "daily", "recalls", "lastDeathId", "__v", "createdAt", "updatedAt"]

// the character this request may touch (by its _id, or by its owner's id), or null
// once the answer has gone out
async function ownCharacter(req, res, { byOwner = false } = {}){
    const id = String(req.params.id ?? "")
    const character = byOwner ? await Character.findOne({ owner: id }) : await Character.findById(id)
    if(!character){ res.json("notfound"); return null }
    if(String(character.owner) !== String(req.userId)){ res.json("notyours"); return null }
    return character
}

// THE HALL OF LEGENDS (client/src/components/playerListUI.js): the top characters
// by RENOWN - their level and the farthest they've ventured into the open world
// (maxDistanceTraveled, metres from its spawn), RENOWN_PER_LEVEL metres to a
// level. Two at the same level: the farther-travelled leads; and enough distance
// outweighs a couple of levels (a level 8 who's gone 1,000 m, 2,600, beats a
// level 10 at 320 m, 2,320). Names, levels, distances and vessels only - never an
// owner or _id. Plus the asker's own standing. The top list is every character
// sorted, so it's cached TOP_CACHE_MS.
const RENOWN_PER_LEVEL = 200
const TOP_COUNT = 5
const TOP_CACHE_MS = 30000
const renownExpr = { $add: [
    { $multiply: [{ $ifNull: ["$lvl", 1] }, RENOWN_PER_LEVEL] },
    { $ifNull: ["$maxDistanceTraveled", 0] },
] }
const namedOnly = { name: { $exists: true, $nin: ["", null] } }
let topCache = { at: 0, list: null, total: 0 }

router.get("/hall/legends", auth, async (req, res) => {
    try {
        const now = Date.now()
        if(!topCache.list || now - topCache.at > TOP_CACHE_MS){
            const [list, total] = await Promise.all([
                Character.aggregate([
                    { $match: namedOnly },
                    { $project: { name: 1, lvl: 1, maxDistanceTraveled: 1, vessel: 1, owner: 1, renown: renownExpr } },
                    { $sort: { renown: -1, lvl: -1, _id: 1 } },
                    { $limit: TOP_COUNT },
                ]),
                Character.countDocuments(namedOnly),
            ])
            topCache = { at: now, list, total }
        }
        const mine = await Character.findOne({ owner: req.userId }, { lvl: 1, maxDistanceTraveled: 1 }).lean()
        let me = null
        if(mine){
            const renown = (mine.lvl ?? 1) * RENOWN_PER_LEVEL + (mine.maxDistanceTraveled ?? 0)
            const ahead = await Character.countDocuments({ ...namedOnly, $expr: { $gt: [renownExpr, renown] } })
            me = { rank: ahead + 1, renown, lvl: mine.lvl ?? 1, distance: Math.floor(mine.maxDistanceTraveled ?? 0) }
        }
        res.json({
            top: topCache.list.map(c => ({
                name: c.name,
                lvl: c.lvl ?? 1,
                distance: Math.floor(c.maxDistanceTraveled ?? 0),
                vessel: c.vessel ?? null,
                renown: c.renown,
                isMe: String(c.owner) === String(req.userId),
            })),
            me,
            total: topCache.total,
            perLevel: RENOWN_PER_LEVEL,
        })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// THE GUILD'S TOP HUNTERS (client/src/htmlcomp/guildboard.js): every named character by guild
// RANK (F..S, rankNumber 0..6) first, then level, then experience, then name - places 1, 2, 3...
// with no gaps. Only what the board shows (name, vessel, level, rank, titles) - never an owner,
// an _id or a save. Top HUNTERS_COUNT, plus the asker's own place.
const HUNTERS_COUNT = 50
const HUNTERS_CACHE_MS = 30000
const RANK_LABELS = ["f", "e", "d", "c", "b", "a", "s"]
let huntersCache = { at: 0, list: null }
const rankNumberOf = c => {
    const n = c.rank?.rankNumber
    if(Number.isFinite(n)) return Math.max(0, Math.min(RANK_LABELS.length - 1, n))
    const i = RANK_LABELS.indexOf(String(c.rank?.rankLabel ?? "").toLowerCase())
    return i < 0 ? 0 : i
}
router.get("/hall/hunters", auth, async (req, res) => {
    try {
        const now = Date.now()
        if(!huntersCache.list || now - huntersCache.at > HUNTERS_CACHE_MS){
            const all = await Character.find(namedOnly, { name: 1, vessel: 1, gender: 1, lvl: 1, exp: 1, rank: 1, titles: 1, owner: 1 }).lean()
            all.sort((a, b) => rankNumberOf(b) - rankNumberOf(a)
                || (b.lvl ?? 1) - (a.lvl ?? 1)
                || (b.exp ?? 0) - (a.exp ?? 0)
                || String(a.name).localeCompare(String(b.name)))
            huntersCache = { at: now, list: all }
        }
        const list = huntersCache.list
        const row = (c, i) => ({
            place: i + 1,
            name: c.name,
            vessel: VESSEL_IDS.includes(c.vessel) ? c.vessel : c.gender === "female" ? "doll" : "puppet",
            lvl: c.lvl ?? 1,
            rank: RANK_LABELS[rankNumberOf(c)],
            titles: (c.titles ?? []).map(t => ({ titleId: t?.titleId, dn: t?.dn })).filter(t => t.titleId || t.dn),
            isMe: String(c.owner) === String(req.userId),
        })
        const mine = list.findIndex(c => String(c.owner) === String(req.userId))
        res.json({
            top: list.slice(0, HUNTERS_COUNT).map(row),
            me: mine >= 0 ? row(list[mine], mine) : null,
            total: list.length,
        })
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

// every character at once - the master control's, never a player's
router.get("/", async (req, res) => {
    try {
        res.json(await Character.find())
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})
router.get("/:id", auth, async (req, res) => {
    try {
        // my own character only (by my owner id)
        if(String(req.params.id) !== String(req.userId)) return res.json("notyours")
        const charDet = await Character.findOne({owner: req.params.id})

        if(!charDet) return res.json("notfound")

        res.json(charDet)
    } catch (error) {
        res.send(error).status(400)
    }
})
router.post("/save", auth, async (req, res) => {

    try {
        const { owner, name, vessel, gender, cloth, pants, hair,hairColor, boots, clothColor, pantsColor, skinColor } = req.body
        // a character for my own account only
        if(String(owner) !== String(req.userId)) return res.json("notyours")
        if(typeof name !== "string" || !name.trim() || name.length > 40) return res.json("badname")

        const exists = await Character.findOne({ name })
        if (exists) return res.json("exist")
        const lifeRandomHp = 100 + (Math.floor(100 * Math.random()))
        const lifeRandomMp = 100 + (Math.floor(100 * Math.random()))
        const lifeRandomSp = 300 + (Math.floor(100 * Math.random()))
        const newCharacter = new Character({
            owner,
            name,
            // the body (client/src/charactersystem/vessels.js) - a client
            // from before vessels sends a gender instead: "female" was the Doll
            vessel: VESSEL_IDS.includes(vessel) ? vessel : gender === "female" ? "doll" : "puppet",
            hairColor,
            cloth,
            pants,
            hair,
            boots,
            clothColor,
            pantsColor,
            skinColor,
            stats: { weapon: 1, accuracy: 1, critical: 1, dex: 1, strength: 1, magic: 1, spd: 3.4, atkSpd: 0.9 },
            lvl: 1,
            hp: lifeRandomHp, maxHp: lifeRandomHp,
            mp: lifeRandomMp, maxMp: lifeRandomMp,
            sp: lifeRandomSp, maxSp: lifeRandomSp,
            defeatedFoes: [
                { foeType: "monster", total: 0 },
                { foeType: "human", total: 0 },
                { foeType: "demon", total: 0 },
                { foeType: "higherdemon", total: 0 },
                { foeType: "dragon", total: 0 },
                { foeType: "god", total: 0 },
            ],
            x: 0, y: 1, z: -2,
            items: [],
            skills: [
                {
                    slotNumber: 1,
                    equiped: true,
                    isActive: false,
                    name: "flexaura",
                    lvl: 1,
                    pointsToClaim: 1,
                    pointsForUpgrade: 1,
                    element: "normal",
                    starter: true,
                    // requireMode left out on purpose - see the server's copy
                    skillType: "na",
                    animationLoop: false,
                    displayName: "Flex aura",
                    castDuration: 10,
                    returnModeDura: 900,
                    skillCoolDown: 2000,
                    demand: [{ name: "mp", minCost: 1, cost: 0.3 }],
                    // an array here (the server's copy has a bare object) - getSkillEffect
                    // .find()s over every client skill's effects
                    effects: [{ effectType: "buff", dmgPm: 0, plusDmg: 0, chance: 0, bashPower: 0 }],
                    skillrank: 0,
                    upgradePlus: 60,
                    desc: "You can conceal and show your aura, best to do when you want someone to easily spot you in certain places. It grows with your strength - from faint glitter to a towering blaze as your life, mana and stamina rise - and a darkness aptitude shows in it as black flame.",
                }],
            titles: [],
            currentPlace: { placeId: 10, name: "room", areaType: "room" },
            prevPlace: { placeId: 0, name: "na", areaType: "na" },
            places: [],
            status: [],
            // regens: { sp: 0, hp: 0, mana: 0 },
            monsSoul: 1,
            coins: 0,
            assets: { krit: 0, fins: 0, dramite: 0 },
            survival: { hunger: 100, sleep: 100, bodytemp: 35 },
            aptitude: generateAptitudes(),
            monsterKilled: 0,
            defeatedMonsters: [],
            blessings: [],
            stories: [],
            quests: [{
                qName: "talk-to-emilia-1",
                qTtle: "Meet The Receptionist",
                desc: "After being found near dead in the woods, A guild member took you to the guild",
                questRequirements: { reqType: false, completed: true },
            }],
            clearedQuests: [],
            race: "human",
            characterType: "player",
            lastSpoken: "none",
        })

        await newCharacter.save()
        res.json(newCharacter)

    } catch (error) {
        res.send(error).status(400)
    }
})
router.patch("/updateloc/:id", auth, async (req,res) => {

    try {
        const {mypos, survival} = req.body
        if(!await ownCharacter(req, res)) return
        const characterUpdated = await Character.findByIdAndUpdate(req.params.id, {x: mypos.x, z: mypos.z, survival}, {new: true})

        res.json(characterUpdated)
    } catch (error) {
        res.json(error).status(400)
    }
})
router.patch("/updateplace/:id", auth, async (req,res) => {

    try {
        const ourDetails = await ownCharacter(req, res)
        if(!ourDetails) return
        const curPlace = req.body.currentPlace
        const hadVisited = ourDetails.places.some(placeName => placeName == curPlace)
        let myPlaces
        if(!hadVisited){
            myPlaces = [...ourDetails.places, curPlace]
        }else{
            myPlaces = ourDetails.places
        }
        const characterUpdated = await Character.findByIdAndUpdate(req.params.id, {currentPlace: req.body.currentPlace, places: myPlaces}, {new: true})

        res.json(characterUpdated)
    } catch (error) {
        res.json(error).status(400)
    }
})
router.patch("/additem/:id", auth, async (req,res) => {

    try {
        const character = await ownCharacter(req, res, { byOwner: true })
        if(!character) return
        const cannotDuplicates = ['sword', 'armor', 'shield', 'gear', 'helmet']
        let canDuplicate = true
        cannotDuplicates.forEach(itemName => {
            if(itemName === req.body.itemType) canDuplicate = false            
        })
        
        if(!canDuplicate){
            character.items.push(req.body)
            const theCharac = await Character.findByIdAndUpdate(character._id, character, {new: true})
            return res.json(theCharac)
        }
        const isHave = character.items.some(item => item.name === req.body.name)
        if(isHave){
            character.items.map(item => item.name === req.body.name ? {...item, qnty: item.qnty+=req.body.qnty } : item)
        }else{
            character.items.push(req.body)
        }

        const theCharac = await Character.findByIdAndUpdate(character._id, character, {new: true})
        res.json(theCharac)
    } catch (error) {
        res.json(error).status(400)
    }
})
router.patch("/updateweapon/:id", auth, async (req,res) => {

    try {
        const character = await ownCharacter(req, res)
        if(!character) return

        const theCharac = await Character.findByIdAndUpdate(character._id, {weapon: req.body}, {new: true})

        res.json(theCharac)
    } catch (error) {
        res.json(error).status(400)
    }
})
router.patch("/deductitem/:id", auth, async (req,res) => {
    try {
        let character = await ownCharacter(req, res)
        if(!character) return
        const theItem = character.items.find(item => item.meshId === req.body.meshId)
        if(!theItem) return

        if(theItem){
            if(theItem.qnty === 1){
                character.items = character.items.filter(item => item.meshId !== req.body.meshId)
            }else{
                character.items = character.items.map(item => item.meshId === req.body.meshId ? {...item, qnty: item.qnty-=req.body.qnty } : item)
                // check again baka naging 0 na pagka bawas

                const updatedItem = character.items.find(item => item.meshId === req.body.meshId)
                if(updatedItem.qnty < 1){
                    character.items = character.items.filter(item => item.meshId !== req.body.meshId)
                }
            }
        }

        const theCharac = await Character.findByIdAndUpdate(req.params.id, character, {new: true})
        
        res.json(theCharac)
    } catch (error) {
        res.json(error).status(400)
    }
})
router.patch("/updateall/:id", auth, async (req,res) => {
    try {
        const character = await ownCharacter(req, res)
        if(!character) return
        
        // the farthest-travelled record only ever goes up - a tab or device that was
        // open before another raised it must not write the older, smaller number back.
        // The NPCs talked to only ever grow too: they're added to what's saved, never
        // written over it, so a tab that hasn't heard of the latest one can't lose it
        // `daily` (the check-in calendar) is the server's own - only PATCH /daily/:id below
        // moves it, by its own clock. A save never writes it back: a tab holding an older
        // copy would otherwise undo a check-in and let the day be claimed again
        const { maxDistanceTraveled, talkedTo, daily, ...fields } = req.body ?? {}
        // what only the server writes - the wallet above all (SERVER_FIELDS)
        SERVER_FIELDS.forEach(key => delete fields[key])
        Object.keys(fields).forEach(key => { if(key.startsWith("$") || key.startsWith("wallet.")) delete fields[key] })
        const update = { ...fields }
        if(Number.isFinite(maxDistanceTraveled) && maxDistanceTraveled >= 0) update.$max = { maxDistanceTraveled }
        if(Array.isArray(talkedTo)) update.$addToSet = { talkedTo: { $each: talkedTo.filter(id => typeof id === "string") } }
        const theCharac = await Character.findByIdAndUpdate(req.params.id, update, {new: true})

        res.json(theCharac)
    } catch (error) {
        res.json(error).status(400)
    }
})
// ── DAILY CHECK-IN (client/src/daily/) ─────────────────────────────────────────
// The day is THIS server's: it turns over at DAILY_RESET_UTC_HOUR (20:00 UTC = 4:00 AM
// in UTC+8), so changing a PC's clock checks in nothing. Missed days aren't lost - the
// 28-day calendar only moves on when you check in (MIR4's "accumulated" check-in); the
// streak counts days in a row on top of that. The rewards themselves are the client's
// table (client/src/daily/dailyRewards.js) - this only says which day was claimed.
//   body { action: "status" }   where things stand, nothing changes
//   body { action: "checkin" }  claim today's - once a server day
const DAILY_RESET_UTC_HOUR = 20
const DAY_MS = 24 * 60 * 60 * 1000
const CHECKIN_DAYS = 28
const dailyDayNumber = now => Math.floor((now - DAILY_RESET_UTC_HOUR * 3600000) / DAY_MS)
const dailyResetAt = day => day * DAY_MS + DAILY_RESET_UTC_HOUR * 3600000
function dailyOf(character){
    const d = character.daily ?? {}
    return { count: d.count ?? 0, cycle: d.cycle ?? 0, lastDay: d.lastDay ?? -1, streak: d.streak ?? 0, bestStreak: d.bestStreak ?? 0 }
}
function dailyInfo(daily, now, extra = {}){
    const today = dailyDayNumber(now)
    return {
        today, serverNow: now, nextResetAt: dailyResetAt(today + 1), days: CHECKIN_DAYS,
        daily,
        checkedInToday: daily.lastDay === today,
        // the streak as it stands: one missed day and it's over (0 until the next check-in)
        streak: daily.lastDay >= today - 1 ? daily.streak : 0,
        ...extra,
    }
}
router.patch("/daily/:id", auth, async (req, res) => {
    try {
        const character = await ownCharacter(req, res)
        if(!character) return
        const now = Date.now()
        const today = dailyDayNumber(now)
        const daily = dailyOf(character)
        if(req.body?.action !== "checkin") return res.json(dailyInfo(daily, now, { ok: true }))
        if(daily.lastDay === today) return res.json(dailyInfo(daily, now, { ok: false, reason: "claimed" }))

        // a finished calendar starts over at day 1
        const restart = daily.count >= CHECKIN_DAYS
        const count = (restart ? 0 : daily.count) + 1
        const streak = daily.lastDay === today - 1 ? daily.streak + 1 : 1
        const next = {
            count, cycle: daily.cycle + (restart ? 1 : 0), lastDay: today,
            streak, bestStreak: Math.max(daily.bestStreak, streak),
        }
        // only if today hasn't been claimed meanwhile (two tabs, a double tap): the
        // condition and the write are one operation, so exactly one of them wins
        const saved = await Character.findOneAndUpdate(
            { _id: character._id, "daily.lastDay": { $ne: today } },
            { $set: { daily: next } },
            { new: true },
        )
        if(!saved) return res.json(dailyInfo(dailyOf(await Character.findById(character._id)), now, { ok: false, reason: "claimed" }))
        res.json(dailyInfo(next, now, { ok: true, claimedDay: count, cycle: next.cycle }))
    } catch (error) {
        res.json({ error: String(error?.message ?? error) })
    }
})
router.patch("/myquest/add/:id", auth, async (req, res) => {
    try {
        const character = await ownCharacter(req, res)
        if(!character) return
        character.quests.push(req.body)
        const newQuests = character.quests
        const theCharac = await Character.findByIdAndUpdate(req.params.id, { quests: newQuests}, {new: true})
        res.json(theCharac)
    } catch (error) {
        res.json(error).status(400)
    }
})
// npc-defeat title rewards (duelSystem.js's receiveTitle, client/src/components/titleUI.js) -
// only one LIVING character may hold a given titleId at once. Deliberately
// no separate "who holds this title" table - just query the live Character
// collection directly, so a title frees itself up automatically the moment
// its holder's document is deleted (DELETE /delete/:id below), with no
// extra cleanup hook needed anywhere. Known trade-off: the findOne-then-push
// below is two separate steps, not one atomic operation, so there's a small
// race window if two players claimed the exact same title in the same
// instant - acceptable at this project's scale (a duel is inherently 1-on-1,
// not a source of real simultaneous claims), not worth a dedicated
// unique-indexed collection for.
router.patch("/claim-title/:id", auth, async (req, res) => {
    try {
        const { titleId, dn } = req.body
        const character = await ownCharacter(req, res)
        if(!character) return

        const alreadyHeld = await Character.findOne({ "titles.titleId": titleId })
        if(alreadyHeld) return res.json({ claimed: false, reason: "taken" })

        character.titles.push({ titleId, dn })
        const updated = await Character.findByIdAndUpdate(req.params.id, { titles: character.titles }, { new: true })

        res.json({ claimed: true, titles: updated.titles })
    } catch (error) {
        res.json(error).status(400)
    }
})
// ── DEATH AND THE RECALL (client charactersystem/recall.js) ─────────────────────
// A character who dies is pulled back by the guild's Aptitude Crystal (the Recall) and wakes in
// their own room in the guild hall, Vanessa asleep in a chair beside the bed (client vigil/).
// Each Recall costs everything loose: every coin in the bag (bronze, silver, gold - the
// "currency" items) and the VesselPay balance (lib/wallet.js forfeit; tcp wipes it too, on
// "will-die"). Gear, skills, levels and quests stay. MAX_RECALLS of them, then the next death
// deletes the character - the old permadeath.
//   body { deathId }  the client's id for this death - a retry of a death already answered
//                     (its answer lost on the way) gets the same answer, never a second count
// Answers { recalled: true, recalls, left, forfeited, coinsLost } or { deleted: true, ... }
const MAX_RECALLS = 5
// where you wake: your own room up the guild hall's stairs (client constants/places/guildHall.js
// STARTING_ROOM), beside the bed on its loft (floor y 3.5)
const RECALL_PLACE = { placeId: 10, name: "Simple Room", areaType: "room" }
const RECALL_SPOT = { x: -3, y: 4.6, z: 3.3 }
// what's left in you when you wake - Vanessa spent all her healing on it
const RECALL_HP = 0.4
const RECALL_MP = 0.2
const RECALL_SP = 0.3
const recallAnswer = (recalls, extra = {}) => ({ recalled: true, recalls, left: Math.max(0, MAX_RECALLS - recalls), max: MAX_RECALLS, ...extra })
router.patch("/died/:id", auth, async (req, res) => {
    try {
        const character = await ownCharacter(req, res)
        if(!character) return
        const deathId = typeof req.body?.deathId === "string" ? req.body.deathId.slice(0, 64) : ""
        const used = character.recalls ?? 0
        // asked again about a death already answered
        if(deathId && character.lastDeathId === deathId) return res.json(recallAnswer(used, { repeat: true }))

        let forfeited = 0
        const wipeWallet = async () => {
            try { forfeited = (await forfeit(String(character.owner), "died")).forfeited ?? 0 }
            catch(err){ console.warn("[characters] wallet forfeit failed", err?.message) }
        }

        // the crystal has nothing left to pull: gone, as it always was before the Recall
        if(used >= MAX_RECALLS){
            await Character.findByIdAndDelete(character._id)
            await wipeWallet()
            await leaveClan(character._id).catch(err => console.warn("[characters] clan leave failed", err?.message))
            return res.json({ deleted: true, _id: character._id, recalls: used, max: MAX_RECALLS, forfeited })
        }

        // the purse stays where they fell
        const items = Array.isArray(character.items) ? character.items : []
        const coinsLost = {}
        items.forEach(item => {
            if(item?.itemCateg !== "currency") return
            coinsLost[item.name] = (coinsLost[item.name] ?? 0) + (Number(item.qnty) || 0)
        })
        const kept = items.filter(item => item?.itemCateg !== "currency")
        const share = (max, part) => Math.max(1, Math.round((Number(max) || 1) * part))
        // only if no other answer for this character landed meanwhile (two tabs, a retry):
        // the condition and the write are one operation, so a death is counted once
        const saved = await Character.findOneAndUpdate(
            { _id: character._id, lastDeathId: character.lastDeathId ?? null },
            {
                $inc: { recalls: 1 },
                $set: {
                    lastDeathId: deathId || `death_${Date.now()}`,
                    waking: true,
                    items: kept,
                    hp: share(character.maxHp, RECALL_HP),
                    mp: share(character.maxMp, RECALL_MP),
                    sp: share(character.maxSp, RECALL_SP),
                    status: [],
                    mode: "idle",
                    currentPlace: RECALL_PLACE,
                    x: RECALL_SPOT.x, y: RECALL_SPOT.y, z: RECALL_SPOT.z,
                    // fed and rested by the guild while they slept
                    "survival.hunger": Math.max(50, character.survival?.hunger ?? 0),
                    "survival.sleep": 100,
                    "survival.bodytemp": 35,
                },
            },
            { new: true },
        )
        if(!saved){
            const now = await Character.findById(character._id)
            if(!now) return res.json({ deleted: true, _id: character._id })
            return res.json(recallAnswer(now.recalls ?? 0, { repeat: true }))
        }
        await wipeWallet()
        res.json(recallAnswer(saved.recalls, { forfeited, coinsLost }))
    } catch (error) {
        res.json({ error: String(error?.message ?? error) })
    }
})

// update haveBot to false after bot destroyed !
// my own character only (it had no check at all - anyone could delete anyone's), and
// it answers with nothing but the outcome (it used to send back EVERY character)
router.delete("/delete/:id", auth, async (req,res) => {
    try{
        const theChar = await ownCharacter(req, res)
        if(!theChar) return
        await Character.findByIdAndDelete(req.params.id)
        await leaveClan(req.params.id).catch(err => console.warn("[characters] clan leave failed", err?.message))
        // permadeath: the VesselPay balance goes with the character (tcp wipes it too, on "will-die")
        let forfeited = 0
        try { forfeited = (await forfeit(String(theChar.owner), "died")).forfeited ?? 0 } catch(err){ console.warn("[characters] wallet forfeit failed", err?.message) }
        res.json({ deleted: true, _id: req.params.id, forfeited })
    }catch(err){
        // used to fall through to a second res.json() call after this catch
        // (a response had already been sent) - that throws its own
        // ERR_HTTP_HEADERS_SENT error on top of whatever failed above
        res.status(400).json(err)
    }
})

function generateAptitudes(luckPercentage = 0.3) {
    const elements = [
        { name: 'fire',     weight: 1.0  },
        { name: 'water',    weight: 0.7  },
        { name: 'earth',    weight: 0.5  },
        { name: 'light',    weight: 0.25 },
        { name: 'darkness', weight: 0.15 },
    ]
    let result = elements
        .filter(el => Math.random() < luckPercentage * el.weight)
        .map(el => ({ element: el.name, level: 1 }))

    if (result.length === 0) {
        const fallback = elements[Math.floor(Math.random() * elements.length)]
        result = [{ element: fallback.name, level: 1 }]
    }

    return result
}

module.exports = router