const router = require("express").Router()
const bcrypt = require("bcrypt")
const jwt = require("jsonwebtoken")
const crypto = require("crypto")
require("dotenv").config()

const Users = require("../models/userM.js")
const { adminAuth, rateLimit, userIdOf, tokenOf, publicUser } = require("../lib/guard.js")

// SECURITY (2026-11-18): no route here hands out a password hash any more
// (publicUser), nothing logs a request body (it held the password in plain
// text), the account list and account edits need the admin key, logins and
// registrations are rate limited per address, and a banned account can't log in.

function auth(req,res, next){
    const id = userIdOf(tokenOf(req))
    if(!id) return res.json('did not pass authentication')
    req.userId = id
    next()
}

// usernames as the register form allows them (client/src/pages/authform.js), checked here too
const USERNAME = /^[^\s<>"'`\\/]{3,24}$/
const PASSWORD_MIN = 6
const PASSWORD_MAX = 200
const validCredentials = (username, password) =>
    typeof username === "string" && USERNAME.test(username) &&
    typeof password === "string" && password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX

// wrong passwords: 15 tries per address in 15 minutes, forgiven by a right one
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 15 })
const registerLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 10 })

// every account - the master control's, never a player's
router.get("/", adminAuth, async (req, res) => {
    try {
        const allusers = await Users.find().lean()
        res.json(allusers.map(publicUser))
    } catch (error) {
        res.status(500).json({ error: error.message })
    }
})

router.post("/register", registerLimit, async (req, res) => {
    const { username, password } = req.body ?? {}
    try {
        if(!validCredentials(username, password)) return res.json("badcredentials")
        const Uzer = await Users.findOne({username: username})
        if(Uzer) return res.json("Username Exist").status(400)

        const pass = await bcrypt.hash(password, 10)

        const newUser = new Users({username, password: pass})

        await newUser.save()

        const token = jwt.sign({id: newUser._id}, process.env.JWT_SEC)

        res.json({token, details: publicUser(newUser)})

    } catch (error) {
        console.error("[users/register]", error?.message ?? error)
        res.json("registerfailed")
    }
})

// GUEST ACCOUNTS - "Play as Guest" on the home page. One click makes a real
// account: a Guest##### username and a random secret as its password. The
// client keeps both on that device (localStorage) and logs back in with the
// ordinary /login, so a guest's hero is still there next visit. /claim gives
// it a username and password of the player's choosing - the same account, so
// the character (owner: the user's _id) stays.
// What the client gets back about a guest - not the password hash
const guestDetails = user => ({ _id: user._id, username: user.username, isGuest: user.isGuest })

// guests are one click, so cap them per address - in memory, so a restart
// resets it, which is fine for a speed bump. The address is the LAST
// x-forwarded-for entry: the one Render's proxy adds, not one a client wrote
const GUESTS_PER_HOUR = 10
const guestsByAddress = new Map()
function tooManyGuests(req){
    const forwarded = req.headers["x-forwarded-for"]?.split(",").pop().trim()
    const address = forwarded || req.ip
    const hourAgo = Date.now() - 3600000
    const recent = (guestsByAddress.get(address) ?? []).filter(t => t > hourAgo)
    if(recent.length >= GUESTS_PER_HOUR) return true
    recent.push(Date.now())
    guestsByAddress.set(address, recent)
    return false
}

router.post("/guest", async (req, res) => {
    try {
        if(tooManyGuests(req)) return res.json("toomanyguests")

        let username = null
        for(let tries = 0; tries < 8 && !username; tries++){
            const name = `Guest${crypto.randomInt(10000, 100000)}`
            if(!await Users.exists({ username: name })) username = name
        }
        if(!username) return res.json("guestfailed")

        const secret = crypto.randomBytes(24).toString("hex")
        const newUser = new Users({ username, password: await bcrypt.hash(secret, 10), isGuest: true })
        await newUser.save()

        const token = jwt.sign({id: newUser._id}, process.env.JWT_SEC)

        res.json({ token, details: guestDetails(newUser), guestSecret: secret })
    } catch (error) {
        console.error("[users/guest]", error?.message ?? error)
        res.json("guestfailed")
    }
})

// a guest (the token's account) picks its own username and password
router.post("/claim", auth, async (req, res) => {
    const { password } = req.body
    const username = typeof req.body.username === "string" ? req.body.username.trim() : ""
    try {
        if(!validCredentials(username, password)) return res.json("claimfailed")

        const guest = await Users.findById(req.userId)
        if(!guest || !guest.isGuest) return res.json("notguest")
        if(await Users.exists({ username })) return res.json("Username Exist")

        guest.username = username
        guest.password = await bcrypt.hash(password, 10)
        guest.isGuest = false
        await guest.save()

        const token = jwt.sign({id: guest._id}, process.env.JWT_SEC)

        res.json({ token, details: guestDetails(guest) })
    } catch (error) {
        console.error("[users/claim]", error?.message ?? error)
        res.json("claimfailed")
    }
})

router.post("/login", loginLimit, async (req, res) => {
    const {username, password} = req.body ?? {}
    try {
        if(typeof username !== "string" || typeof password !== "string" || password.length > PASSWORD_MAX) return res.json("norecord")
        const validPerson = await Users.findOne({username})
        if(!validPerson) return res.json("norecord")

        const isPassValid = await bcrypt.compare(password, validPerson.password)
        if(!isPassValid) return res.json("norecord")
        loginLimit.reset(req)

        // banned by an admin (tcp's master control) - the reason goes with it
        if(validPerson.security?.banned) return res.json({ banned: true, reason: validPerson.security.bannedReason || "" })

        const token = jwt.sign({id: validPerson._id}, process.env.JWT_SEC)

        res.json({token, details: publicUser(validPerson)}).status(200)
    } catch (error) {
        res.status(400).json("norecord")
    }
})

// a fresh token for MY account - it used to sign one for any id it was given,
// so any logged-in player could take over any other account
router.get("/:id", auth, async (req, res) => {
    try {
        if(String(req.params.id) !== req.userId) return res.json("norecord")
        const validPerson = await Users.findById(req.params.id)
        if(!validPerson) return res.json("norecord")
        if(validPerson.security?.banned) return res.json({ banned: true, reason: validPerson.security.bannedReason || "" })

        const token = jwt.sign({id: validPerson._id}, process.env.JWT_SEC)

        res.json({token, details: publicUser(validPerson)}).status(200)
    } catch (error) {
        res.status(400).json("norecord")
    }
})

// edits an account wholesale - the master control's only (it had no check at all:
// anyone could rewrite anyone's password or make themselves an admin)
router.patch("/:id", adminAuth, async (req,res) => {
    try {
        const { username, isAdmin } = req.body ?? {}
        const update = {}
        if(typeof username === "string" && USERNAME.test(username)) update.username = username
        if(typeof isAdmin === "boolean") update.isAdmin = isAdmin
        const updatedUzer = await Users.findByIdAndUpdate(req.params.id, update, {new: true})
        res.json(publicUser(updatedUzer))
    } catch (error) {
        res.status(400).json({ error: error.message })
    }
})


// update haveBot to false after bot destroyed !
router.patch("/botdestroyed/:id", async (req,res) => {

    // try {
    //     const updatedUzer = await Users.findByIdAndUpdate(req.params.id,{haveBot: false}, {new: true})

    //     res.send(updatedUzer)
    // } catch (error) {
    //     res.send(error).status(400)
    //     log(error)
    // }
})

module.exports = router