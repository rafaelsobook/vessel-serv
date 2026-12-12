const express = require("express")
const cors = require("cors")
const app = express()
const PORT = process.env.PORT || 8100

const dbCon = require("./dbcon.js")

// Express 5 already forwards a rejected async route handler to its own
// error-handling middleware (a real crash-safety improvement over Express 4),
// so a single bad request/route can't take the whole process down. These two
// are the remaining gap: anything that rejects/throws outside the request
// lifecycle (a stray fire-and-forget promise, a bug in a .then() callback,
// etc.) has nothing else to catch it. Logging instead of letting the
// platform's default (silently exit/restart) makes prod failures visible
// instead of just showing up as an unexplained downtime blip.
process.on("unhandledRejection", (reason) => {
    console.error("[unhandledRejection]", reason)
})
process.on("uncaughtException", (error) => {
    console.error("[uncaughtException]", error)
})

// says nothing about what it runs on
app.disable("x-powered-by")
app.use(cors())
// Stripe signs the EXACT bytes of its webhook - this one path gets a raw body, before the JSON parser sees it
app.use("/shop/webhook", express.raw({ type: "*/*", limit: "1mb" }))
app.use(express.json({limit: '3mb'}))
app.use(express.urlencoded({extended: false}))

dbCon();

app.get("/", (req, res) => res.send("API OF GRIMWRAITH BORN"))
app.use("/users", require('./routes/userR'))
app.use("/characters", require('./routes/characterR'));
app.use("/quests", require('./routes/questR'));
app.use("/gates", require('./routes/gateR'));
// clans: founded at the guild by a character who holds a title (client/src/clans/)
app.use("/clans", require("./routes/clanR"));
app.use("/worldmessage", require('./routes/worldMessageR'));
// the tcp server's master control: kept placements + characters that aren't online
app.use("/admin", require('./routes/adminR'));
// VesselPay for players: the wallet, withdrawals, Discord linking
app.use("/payouts", require("./routes/payoutR"));
// the Vessel Market: skill tomes for VesselPay or a card (Stripe)
const shopRoutes = require("./routes/shopR")
app.use("/shop", shopRoutes)
shopRoutes.startSweeper()

app.listen(PORT, () => console.log(`Running ... ${PORT}`))
