// THE VESSEL MARKET'S SHELF - what's for sale today, and for how much. Worked out here, from the day
// number alone, so every player sees the same four tomes and the client can't name its own price.
//
//   High tomes (skill rank 2)        CA$4.60
//   Legendary tomes (skill rank 3)   CA$10.00 - and only so many exist: tcp's limited pool (10 per skill per world)
//
// The shop day turns over with the daily rewards (20:00 UTC, characterR.js).
// tomeSkills.json is every High and Legendary tome in tcp's recources/skillTomes.ts - keep it in step.

const SKILLS = require("./tomeSkills.json")

const DAILY_RESET_UTC_HOUR = 20
const DAY_MS = 24 * 60 * 60 * 1000
const dayNumber = (now = Date.now()) => Math.floor((now - DAILY_RESET_UTC_HOUR * 3600000) / DAY_MS)
const resetAt = day => (day + 1) * DAY_MS + DAILY_RESET_UTC_HOUR * 3600000

const PRICE_CENTS = { 2: 460, 3: 1000 }
const SLOTS = { 2: 2, 3: 2 }                 // two High + two Legendary a day
const MIN_LEVEL = 10
// how many of each Legendary tome exist per world (tcp's recources/tomeSupply.ts TOME_COPIES) - only shown to players
const LIMITED_COPIES = 10
// one of each tome a day per account, and a handful of buys in all (the copies are few)
const MAX_PER_SKU_PER_DAY = 1
const MAX_ORDERS_PER_DAY = 4

// a seeded shuffle: the same day always gives the same picks, the next day a different set
function mulberry32(seed){
    let a = seed >>> 0
    return () => {
        a = (a + 0x6D2B79F5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}
function shuffled(list, seed){
    const rand = mulberry32(seed)
    const out = list.slice()
    for(let i = out.length - 1; i > 0; i--){
        const j = Math.floor(rand() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]]
    }
    return out
}

/** Today's shelf: [{ sku, skillName, dn, rank, priceCents, limited }], Legendary first. */
function catalogFor(day){
    const items = []
    for(const rank of [3, 2]){
        const pool = SKILLS.filter(s => s.rank === rank)
        shuffled(pool, day * 7919 + rank * 104729).slice(0, SLOTS[rank]).forEach(s => items.push({
            sku: `${day}:${s.name}`,
            skillName: s.name,
            dn: `Tome of ${s.dn}`,
            rank,
            priceCents: PRICE_CENTS[rank],
            limited: rank === 3,
        }))
    }
    return items
}

/** The shelf entry for an sku, only if it's on TODAY's shelf - never an old or invented one. */
function findOnShelf(sku, now = Date.now()){
    if(typeof sku !== "string" || sku.length > 80) return null
    const day = dayNumber(now)
    return catalogFor(day).find(item => item.sku === sku) ?? null
}

module.exports = { LIMITED_COPIES, SKILLS, PRICE_CENTS, MIN_LEVEL, MAX_PER_SKU_PER_DAY, MAX_ORDERS_PER_DAY, dayNumber, resetAt, catalogFor, findOnShelf, DAY_MS }
