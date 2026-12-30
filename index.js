const express = require('express');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname)));

const SELLER_ID = "4851724";
const API_KEY = "DUOOa49Jeyu8Zx7AKei6";

// ==========================================
// 💡 सुपर मनी की दो यूपीआई आईडी (1:1 रोटेशन के लिए)
// ==========================================
const SUPER_MONEY_UPIS = [
    "ali.vasim@superyes", // पहली यूपीआई आईडी
    "akhtar.84@superyes"  // दूसरी यूपीआई आईडी (इसे अपनी जरूरत के अनुसार बदल लें)
];
let superMoneyIndex = 0;

// छोटे प्लान्स की UPI IDs (Slice हटाया गया)
const AXIS_UPI = "MAB.037323027700221@AXISBANK";
const BHARATPE_UPI = "BHARATPE2F0C0A3E6C88752@unitype";
const GPAY_UPI = "gpay-12208814600@okbizaxis";

// 3:2:1 interleaved rotation (3 Axis, 2 BharatPe, 1 GPay; never 3 Axis in a row)
const SMALL_GATEWAY_CYCLE = [
    'AXIS',
    'BHARATPE',
    'AXIS',
    'GPAY',
    'AXIS',
    'BHARATPE'
];
let smallGatewayIndex = 0;

// सभी प्लान्स की सख्त मैपिंग
const COIN_PLANS = {
    // छोटे प्लान्स (Axis / BharatPe / GPay - 3:2:1 interleaved रोटेशन)
    151: 11000,
    220: 16100,
    330: 24100,
    440: 32100,
    685: 50000,
    1370: 100000,
    1999: 146000,
    
    // नए बड़े प्लान्स (Super Money UPI - 1:1 रोटेशन)
    3000: 219000,
    4500: 328500,
    6500: 474500,
    9000: 657000,
    13000: 949000
};

const activeOrders = new Map();
const processedRrns = new Set();
let paiseCounter = 1;
const ORDER_VALIDITY_MS = 300 * 1000;

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// 1. User Verification
app.post('/api/verify-user', async (req, res) => {
    try {
        const { uid } = req.body;
        if (!uid) return res.status(400).json({ status: 400, message: "UID is missing!" });
        
        const cleanUid = uid.toString().trim();
        const signString = `sellerId=${SELLER_ID}&uid=${cleanUid}&key=${API_KEY}`;
        const sign = crypto.createHash('md5').update(signString).digest('hex').toUpperCase();

        const payload = {
            sellerId: Number(SELLER_ID),
            uid: Number(cleanUid),
            sign: sign
        };

        const response = await axios.post('https://api.duoo.live/api/finance/v1/getUserInfo', payload, {
            headers: { 'Content-Type': 'application/json' }
        });

        return res.json(response.data);
    } catch (error) {
        if (error.response && error.response.data) return res.status(200).json(error.response.data);
        return res.status(500).json({ status: 400, message: "User not found or invalid ID!" });
    }
});

// 2. Order Create
app.post('/api/create-order', (req, res) => {
    try {
        const { uid, amount, orderId } = req.body;
        if (!uid || !amount || !orderId) {
            return res.status(400).json({ success: false, message: "Missing required fields" });
        }

        const baseAmt = Math.round(Number(amount));

        if (!COIN_PLANS.hasOwnProperty(baseAmt)) {
            console.warn(`[SECURITY ALERT] अमान्य प्लान: ₹${amount} | UID: ${uid}`);
            return res.status(400).json({ success: false, message: "अमान्य प्लान!" });
        }

        const coins = COIN_PLANS[baseAmt];
        
        const paise = paiseCounter;
        paiseCounter = (paiseCounter % 90) + 1;
        const exactAmount = Number((baseAmt + (paise / 100)).toFixed(2));

        let assignedGateway = 'AXIS';
        let selectedSmallUpi = AXIS_UPI;
        let selectedSuperMoneyUpi = '';

        if (baseAmt >= 3000) {
            assignedGateway = 'SUPER_MONEY';
            // 1:1 रोटेशन (बारी-बारी से दोनों सुपर मनी यूपीआई चुनना)
            selectedSuperMoneyUpi = SUPER_MONEY_UPIS[superMoneyIndex];
            superMoneyIndex = (superMoneyIndex + 1) % SUPER_MONEY_UPIS.length;
        } else {
            // 3:2:1 interleaved rotation (3 Axis, 2 BharatPe, 1 GPay)
            assignedGateway = SMALL_GATEWAY_CYCLE[smallGatewayIndex];
            smallGatewayIndex = (smallGatewayIndex + 1) % SMALL_GATEWAY_CYCLE.length;
            if (assignedGateway === 'BHARATPE') selectedSmallUpi = BHARATPE_UPI;
            else if (assignedGateway === 'GPAY') selectedSmallUpi = GPAY_UPI;
            else selectedSmallUpi = AXIS_UPI;
        }

        const cleanUid = uid.toString().trim();

        activeOrders.set(orderId, {
            uid: cleanUid,
            baseAmount: baseAmt,
            exactAmount: exactAmount,
            coins: coins,
            status: 'PENDING',
            createdAt: Date.now(),
            gateway: assignedGateway,
            upiUsed: selectedSuperMoneyUpi || selectedSmallUpi
        });

        console.log(`[ORDER CREATED] ID: ${orderId} | UID: ${cleanUid} | Gateway: ${assignedGateway} | UPI: ${selectedSuperMoneyUpi || selectedSmallUpi} | Pay Amount: ₹${exactAmount} | Coins: ${coins}`);
        return res.json({ 
            success: true, 
            orderId: orderId, 
            exactAmount: exactAmount, 
            gateway: assignedGateway,
            smallUpi: selectedSmallUpi,
            superMoneyUpi: selectedSuperMoneyUpi || SUPER_MONEY_UPIS[0]
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Server error" });
    }
});

// 3. Helper: कॉइन डिलीवरी
async function deliverCoinsToUser(uid, coins, orderId) {
    const cleanUid = Number(uid);
    const numCoins = Number(coins);

    const signString = `coins=${numCoins}&orderId=${orderId}&sellerId=${SELLER_ID}&uid=${cleanUid}&key=${API_KEY}`;
    const sign = crypto.createHash('md5').update(signString).digest('hex').toUpperCase();

    const payload = {
        sellerId: Number(SELLER_ID),
        uid: cleanUid,
        coins: numCoins,
        orderId: orderId,
        sign: sign
    };

    try {
        const response = await axios.post('https://api.duoo.live/api/finance/v1/coinSale', payload, {
            headers: { 'Content-Type': 'application/json' }
        });
        console.log("Coins Delivered Successfully:", response.data);
        return response.data;
    } catch (error) {
        console.error("Coin delivery failed:", error.response ? error.response.data : error.message);
        return error.response ? error.response.data : { status: 400, message: "Delivery failed" };
    }
}

// 4. Unified Webhook (includes MacroDroid /webhook)
app.post(['/webhook', '/api/sms-webhook', '/api/payment-webhook', '/api/supermoney-webhook'], async (req, res) => {
    try {
        console.log("================== PAYMENT WEBHOOK HIT ==================");
        
        const senderText = String(req.body.sender || req.body.from || req.body.number || req.body.address || "");
        const messageText = String(req.body.message || req.body.text || req.body.body || req.body.msg || req.body.key || req.body.content || "");
        const titleText = String(req.body.title || req.body.not_title || "");

        console.log("Sender:", senderText);
        console.log("Notification Message:", messageText);
        console.log("Notification Title:", titleText);

        const combinedText = `${senderText} ${titleText} ${messageText}`.trim();
        if (!combinedText) return res.status(200).json({ status: false, reason: "empty" });

        // Ignore OTP / debit / failed / refund messages
        if (/\b(otp|debit|debited|withdrawn|declined|failed|refund|reversal|statement)\b/i.test(combinedText)) {
            console.log("[IGNORED] Non-credit / OTP / debit SMS");
            return res.status(200).json({ status: false, ignored: true });
        }

        // Only allow credit/payment signals (WLITXN / Worldline / BQR-UPI / BharatPe / GPay / received / credited)
        const isAllowedSource = /(wlitxn|worldline|bqr-upi|bharatpe|unitype|axisbank|superyes|okbizaxis)/i.test(combinedText);
        const isCreditText = /\b(received|credited)\b/i.test(messageText);
        if (!isAllowedSource && !isCreditText) {
            console.log("[IGNORED] Unrecognized SMS source/content");
            return res.status(200).json({ status: false, ignored: true });
        }

        // Duplicate RRN protection
        const rrnMatch = messageText.match(/RRN#?\s*([A-Za-z0-9]+)/i);
        const rrn = rrnMatch ? rrnMatch[1] : null;
        if (rrn && processedRrns.has(rrn)) {
            console.log(`[DUPLICATE IGNORED] RRN: ${rrn}`);
            return res.status(200).json({ status: true, duplicate: true, rrn });
        }

        let detectedAmount = 0;
        const amtMatch = messageText.match(/(?:[₹]|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i) 
                      || messageText.match(/(?:Received\s*)?([\d,]+(?:\.\d{1,2})?)\s*(?:Rupees|Rs|INR)/i);
                      
        if (amtMatch) {
            detectedAmount = parseFloat(amtMatch[1].replace(/,/g, ''));
        }

        console.log(`[DETECTED AMOUNT] ₹${detectedAmount}${rrn ? ` | RRN: ${rrn}` : ''}`);
        const now = Date.now();
        let matched = false;

        if (detectedAmount > 0) {
            for (let [ordId, ordData] of activeOrders.entries()) {
                if (ordData.status === 'PENDING') {
                    if ((now - ordData.createdAt) <= ORDER_VALIDITY_MS) {
                        if (Math.abs(ordData.exactAmount - detectedAmount) < 0.001) {
                            console.log(`[MATCH FOUND] Order: ${ordId} (UID: ${ordData.uid}) verified with ₹${detectedAmount}`);
                            ordData.status = 'PAID';
                            ordData.rrn = rrn || null;
                            if (rrn) processedRrns.add(rrn);
                            matched = true;
                            
                            await deliverCoinsToUser(ordData.uid, ordData.coins, ordId);
                            break;
                        }
                    }
                }
            }
        }

        return res.status(200).json({ status: true, matched, amount: detectedAmount, rrn });
    } catch (err) {
        console.error("Webhook processing error:", err);
        return res.status(500).json({ status: false });
    }
});

// 5. Polling Endpoint
app.get('/api/check-order-status', (req, res) => {
    const { orderId } = req.query;
    if (!orderId || !activeOrders.has(orderId)) return res.json({ status: 'NOT_FOUND' });
    return res.json({ status: activeOrders.get(orderId).status });
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
