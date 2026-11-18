const crypto = require("crypto")

// IS THIS PLAYER IN OUR DISCORD? - asked of Discord itself (OAuth2), for a
// VesselPay withdrawal (routes/payoutR.js). The player signs in to Discord in a
// new tab; Discord sends them back here with a code, which proves who they are,
// and /users/@me/guilds/<our guild>/member answers whether they're a member.
//
// Needs a Discord application (discord.com/developers/applications -> New
// Application -> OAuth2): on the REST host set
//   DISCORD_CLIENT_ID       the application's client id
//   DISCORD_CLIENT_SECRET   its client secret
//   DISCORD_REDIRECT_URI    https://vessel-serv.onrender.com/payouts/discord/callback
//                           (added under OAuth2 -> Redirects too, exactly)
//   DISCORD_GUILD_ID        optional - looked up from the invite when missing
//   DISCORD_INVITE_CODE     optional - 8TtvhGCqv8 (discord.gg/8TtvhGCqv8)
// Without the first three, oauthReady() is false and a player types their Discord
// username instead, which the admin checks by hand (method "manual").

const API = "https://discord.com/api/v10"
const INVITE_CODE = process.env.DISCORD_INVITE_CODE || "8TtvhGCqv8"
const INVITE_URL = `https://discord.gg/${INVITE_CODE}`
const config = () => ({
    clientId: process.env.DISCORD_CLIENT_ID,
    clientSecret: process.env.DISCORD_CLIENT_SECRET,
    redirectUri: process.env.DISCORD_REDIRECT_URI,
})
const oauthReady = () => { const c = config(); return !!(c.clientId && c.clientSecret && c.redirectUri) }

// our server's id: set, or read off the invite (public) and kept
let guildId = process.env.DISCORD_GUILD_ID || null
async function ourGuildId(){
    if(guildId) return guildId
    const res = await fetch(`${API}/invites/${encodeURIComponent(INVITE_CODE)}`)
    const body = await res.json().catch(() => null)
    if(!res.ok || !body?.guild?.id) throw new Error("couldn't read the Discord invite - set DISCORD_GUILD_ID")
    guildId = body.guild.id
    return guildId
}

// a sign-in in progress: state -> the account it's for, for 10 minutes
const STATE_MS = 10 * 60 * 1000
const pending = new Map()
setInterval(() => {
    const cutoff = Date.now() - STATE_MS
    pending.forEach((entry, state) => { if(entry.at < cutoff) pending.delete(state) })
}, STATE_MS).unref()

/** Where to send this account to sign in to Discord. */
function startUrl(userId){
    const c = config()
    const state = crypto.randomBytes(24).toString("hex")
    pending.set(state, { userId: String(userId), at: Date.now() })
    const params = new URLSearchParams({
        response_type: "code",
        client_id: c.clientId,
        scope: "identify guilds.members.read",
        state,
        redirect_uri: c.redirectUri,
        prompt: "consent",
    })
    return `https://discord.com/oauth2/authorize?${params}`
}

/**
 * Discord sent the player back. Returns { userId, discord } - discord.inGuild says
 * whether they're in our server. Throws on a bad or stale state, or a failed exchange.
 */
async function finish(code, state){
    const entry = typeof state === "string" ? pending.get(state) : null
    if(!entry || Date.now() - entry.at > STATE_MS) throw new Error("That link has expired - start again from the game.")
    pending.delete(state)
    if(typeof code !== "string" || !code) throw new Error("Discord didn't send a sign-in code.")

    const c = config()
    const tokenRes = await fetch(`${API}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: c.redirectUri, client_id: c.clientId, client_secret: c.clientSecret }),
    })
    const token = await tokenRes.json().catch(() => null)
    if(!tokenRes.ok || !token?.access_token) throw new Error("Discord turned the sign-in down - try again.")
    const auth = { authorization: `Bearer ${token.access_token}` }

    const meRes = await fetch(`${API}/users/@me`, { headers: auth })
    const me = await meRes.json().catch(() => null)
    if(!meRes.ok || !me?.id) throw new Error("Couldn't read your Discord account.")

    const guild = await ourGuildId()
    const memberRes = await fetch(`${API}/users/@me/guilds/${guild}/member`, { headers: auth })
    const inGuild = memberRes.ok

    return {
        userId: entry.userId,
        discord: {
            id: String(me.id),
            username: String(me.username ?? ""),
            globalName: me.global_name ? String(me.global_name) : "",
            inGuild,
            verifiedAt: new Date(),
            method: "oauth",
        },
    }
}

// a check stays good this long - after that the player signs in again, so a member who left doesn't stay "in"
const VERIFIED_FOR_MS = 7 * 24 * 60 * 60 * 1000
function discordStatus(discord, now = Date.now()){
    if(!discord) return { linked: false, ok: false }
    if(discord.method === "manual") return { linked: true, ok: !!discord.username, method: "manual", username: discord.username }
    const age = now - new Date(discord.verifiedAt ?? 0).getTime()
    const stale = !(age >= 0 && age < VERIFIED_FOR_MS)
    return { linked: true, ok: !!discord.inGuild && !stale, method: "oauth", username: discord.username, inGuild: !!discord.inGuild, stale, verifiedAt: discord.verifiedAt }
}

module.exports = { INVITE_URL, oauthReady, startUrl, finish, discordStatus, VERIFIED_FOR_MS }
