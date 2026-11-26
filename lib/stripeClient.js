// STRIPE, from the host's environment (never from code):
//   STRIPE_SECRET_KEY       sk_test_... while testing, sk_live_... for real money
//   STRIPE_WEBHOOK_SECRET   whsec_... - the signing secret of the webhook endpoint  <PUBLIC_URL>/shop/webhook
// Without the key the market still opens, but only VesselPay can pay.

let client = null
let injected = false

function getStripe(){
    if(injected) return client
    if(client) return client
    const key = process.env.STRIPE_SECRET_KEY
    if(!key || !/^sk_(test|live)_/.test(key) && !/^rk_(test|live)_/.test(key)) return null
    const Stripe = require("stripe")
    client = new Stripe(key, { maxNetworkRetries: 2, timeout: 20000, appInfo: { name: "vessel-market" } })
    return client
}
const webhookSecret = () => process.env.STRIPE_WEBHOOK_SECRET || ""
const isLive = () => /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY || "")
// a test page can hand it a fake
function setStripeForTest(fake){ client = fake; injected = !!fake }

module.exports = { getStripe, webhookSecret, isLive, setStripeForTest }
