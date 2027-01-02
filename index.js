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
// 💡 बड़े प्लान्स के लिए 4 यूपीआई आईडी (2 Paytm और 2 Super Money - 1:1:1:1 रोटेशन)
// ==========================================
const LARGE_PAYMENT_UPIS = [
    "ali.vasim@superyes",
    "akhtar.84@superyes",
    "paytm.s2zq023@pty",
    "paytm.s2xzdht@pty"
];
let largePaymentIndex = 0;

// ==========================================
// 💡 छोटे प्लान्स के लिए 3 UPI IDs (Axis, Slice, GPay)
// क्रम: AXIS -> SLICE -> AXIS -> GPAY -> AXIS (3 Axis, 1 Slice, 1 GPay)
// ==========================================
const SMALL_PAYMENT_UPIS = {
    AXIS: "MAB.037323027700221@AXISBANK",
    SLICE: "s4345806770371644@slc",
    GPAY: "gpay-12208814600@okbizaxis"
};
const SMALL_GATEWAY_CYCLE = ['AXIS', 'SLICE', 'AXIS', 'GPAY', 'AXIS'];
let smallGatewayIndex = 0;

// सभी प्लान्स की सख्त मैपिंग
const COIN_PLANS = {
    // छोटे प्लान्स (Axis / Slice / GPay)
    151: 11000,
    220: 16100,
    330: 24100,
    440: 32100,
    685: 50000,
    1370: 100000,
    1999: 146000,
    
    // नए बड़े प्लान्स (Paytm & Super Money - 4 UPIs Rotation)
    3000: 219000,
    4500: 328500,
    6500: 474500,
    9000: 657000,
    13000: 949000
};

const activeOrders = new Map();
const processedRrns = new Set();
const ORDER_VALIDITY_MS = 300 * 1000;

// 5 मिनट से पुराने पेंडिंग ऑर्डर्स हटाने का हेल्पर (PAID ऑर्डर्स को 15 मिनट तक polling के लिए रखें)
function cleanupExpiredOrders(now = Date.now()) {
    for (let [ordId, ordData] of activeOrders.entries()) {
        const maxAge = ordData.status === 'PAID' ? (15 * 60 * 1000) : ORDER_VALIDITY_MS;
        if ((now - ordData.createdAt) > maxAge) {
            activeOrders.delete(ordId);
        }
    }
}

// ==========================================
// 💡 Non-Repeating Random Pool (1 से 50 तक बिना रिपीट हुए रैंडम नंबर जनरेटर)
// ==========================================
let paisePool = [];
function getNextRandomPaise() {
    if (paisePool.length === 0) {
        paisePool = Array.from({ length: 50 }, (_, i) => i + 1);
        for (let i = paisePool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [paisePool[i], paisePool[j]] = [paisePool[j], paisePool[i]];
        }
    }
    return paisePool.pop();
}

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
        cleanupExpiredOrders();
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
        
        const paise = getNextRandomPaise();
        const exactAmount = Number((baseAmt + (paise / 100)).toFixed(2));

        let assignedGateway = 'AXIS';
        let selectedSmallUpi = SMALL_PAYMENT_UPIS.AXIS;
        let selectedLargeUpi = '';

        if (baseAmt >= 3000) {
            assignedGateway = 'LARGE_UPI';
            selectedLargeUpi = LARGE_PAYMENT_UPIS[largePaymentIndex];
            largePaymentIndex = (largePaymentIndex + 1) % LARGE_PAYMENT_UPIS.length;
        } else {
            assignedGateway = SMALL_GATEWAY_CYCLE[smallGatewayIndex];
            smallGatewayIndex = (smallGatewayIndex + 1) % SMALL_GATEWAY_CYCLE.length;
            selectedSmallUpi = SMALL_PAYMENT_UPIS[assignedGateway] || SMALL_PAYMENT_UPIS.AXIS;
        }

        const cleanUid = uid.toString().trim();

        activeOrders.set(orderId, {
            uid: cleanUid,
            baseAmount: baseAmt,
            exactAmount: exactAmount,
            coins: coins,
            status: 'PENDING',
            delivered: false,
            createdAt: Date.now(),
            gateway: assignedGateway,
            upiUsed: selectedLargeUpi || selectedSmallUpi
        });

        console.log(`[ORDER CREATED] ID: ${orderId} | UID: ${cleanUid} | Gateway: ${assignedGateway} | UPI: ${selectedLargeUpi || selectedSmallUpi} | Pay Amount: ₹${exactAmount} | Coins: ${coins}`);
        return res.json({ 
            success: true, 
            orderId: orderId, 
            exactAmount: exactAmount, 
            gateway: assignedGateway,
            smallUpi: selectedSmallUpi,
            largeUpi: selectedLargeUpi || LARGE_PAYMENT_UPIS[0]
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Server error" });
    }
});

// 3. Helper: कॉइन डिलीवरी (Auto-Retry Mechanism for 'Too Frequent' errors)
async function deliverCoinsToUser(uid, coins, orderId, retries = 3) {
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

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const response = await axios.post('https://api.duoo.live/api/finance/v1/coinSale', payload, {
                headers: { 'Content-Type': 'application/json' }
            });
            console.log("Coins Delivered Successfully:", response.data);
            const data = response.data || {};
            const ok = data.code === 200 || data.status === 200 || data.success === true;
            return { ok, data };
        } catch (error) {
            const errData = error.response ? error.response.data : error.message;
            console.error(`Coin delivery attempt ${attempt} failed:`, errData);

            const isTooFrequent = error.response && error.response.data && 
                JSON.stringify(error.response.data).includes('too frequent');

            if (attempt < retries && (isTooFrequent || (error.response && error.response.status >= 400))) {
                console.log(`Retrying delivery in 2 seconds (Attempt ${attempt + 1}/${retries})...`);
                await new Promise(resolve => setTimeout(resolve, 2000));
            } else {
                return { ok: false, data: errData };
            }
        }
    }
}

// फैंसी/स्टाइलिश यूनिकोड कैरेक्टर्स को नॉर्मल टेक्स्ट में बदलने का फंक्शन
function normalizeFancyText(text) {
    if (!text) return "";
    let normalized = "";
    for (let char of text) {
        const code = char.codePointAt(0);
        if (code >= 0x1D400 && code <= 0x1D419) normalized += String.fromCharCode(code - 0x1D400 + 65);
        else if (code >= 0x1D41A && code <= 0x1D433) normalized += String.fromCharCode(code - 0x1D41A + 97);
        else if (code >= 0x1D7CE && code <= 0x1D7D7) normalized += String.fromCharCode(code - 0x1D7CE + 48);
        else if (code >= 0x1D560 && code <= 0x1D579) normalized += String.fromCharCode(code - 0x1D560 + 65);
        else if (code >= 0x1D57A && code <= 0x1D593) normalized += String.fromCharCode(code - 0x1D57A + 97);
        else if (code >= 0x1D7EC && code <= 0x1D7F5) normalized += String.fromCharCode(code - 0x1D7EC + 48);
        else if (code >= 0xFF10 && code <= 0xFF19) normalized += String.fromCharCode(code - 0xFF10 + 48);
        else normalized += char;
    }
    return normalized;
}

// 4. Unified Webhook (WLITXN SMS + Axis + Slice + GPay + SuperMoney + Paytm)
app.post(['/webhook', '/api/sms-webhook', '/api/payment-webhook', '/api/supermoney-webhook'], async (req, res) => {
    try {
        console.log("================== PAYMENT WEBHOOK HIT ==================");
        console.log("Raw Body:", JSON.stringify(req.body));
        const now = Date.now();
        cleanupExpiredOrders(now);

        const rawSender = req.body.sender || req.body.from || req.body.number || req.body.address || "";
        const rawMessage = req.body.message || req.body.text || req.body.body || req.body.msg || req.body.key || req.body.content || "";
        const rawTitle = req.body.title || req.body.not_title || "";

        const senderText = normalizeFancyText(String(rawSender));
        const messageText = normalizeFancyText(String(rawMessage));
        const titleText = normalizeFancyText(String(rawTitle));

        console.log("Sender:", senderText);
        console.log("Notification Message:", messageText);
        console.log("Notification Title:", titleText);

        if (messageText.toLowerCase().includes("sensitive notification content hidden")) {
            console.warn("[WARNING] Phone notification content is hidden! Enable full notification text in phone settings.");
        }

        const combinedText = `${senderText} ${titleText} ${messageText}`.trim();
        const lowerCombined = combinedText.toLowerCase();
        if (!combinedText) return res.status(200).json({ status: false, reason: "empty" });

        // Debit / OTP / failed / refund guards
        if (/\b(otp|debit|debited|withdrawn|declined|failed|refund|reversal|statement)\b/i.test(lowerCombined)) {
            console.log("[IGNORED] Non-credit / OTP / debit alert skipped.");
            return res.status(200).json({ status: false, ignored: true });
        }

        // ऑफ़र / सेटलमेंट / प्रमोशन जैसे नॉन-पेमेंट अलर्ट्स को छांटने के लिए कीवर्ड चेक
        const isSettlementOrOffer = /(settlement\s*(initiated|processed|done)|offer|cashback|reward|discount|win\s*upto|loan|kyc)/i.test(lowerCombined);
        const isPaymentReceived = /(received|credited|paid|sent you|collected|bqr-upi|wlitxn|worldline|@slc|slice)/i.test(lowerCombined);
        const isLikelyPayment = isPaymentReceived || /(rupees|rs\.?|₹|payment|upi|txn)/i.test(lowerCombined);

        if (isSettlementOrOffer || !isPaymentReceived) {
            console.log("[IGNORED] Non-payment / Offer / Settlement / Non-received notification skipped.");
            return res.status(200).json({ status: false, ignored: true });
        }

        // Duplicate RRN protection (e.g., RRN#402588582906)
        const rrnMatch = combinedText.match(/\bRRN#?\s*([A-Za-z0-9]+)/i);
        const rrn = rrnMatch ? rrnMatch[1] : null;
        if (rrn && processedRrns.has(rrn)) {
            console.log(`[DUPLICATE IGNORED] RRN: ${rrn}`);
            return res.status(200).json({ status: true, duplicate: true, rrn });
        }

        let detectedAmount = 0;
        const cleanStr = combinedText.replace(/[,]/g, '');
        const candidateAmounts = [];

        const paymentMatch = cleanStr.match(/(?:rs\.?|inr|₹)\s*(\d+(?:\.\d{1,2})?)\s*(?:received|credited|paid)?/i)
            || cleanStr.match(/(?:received|credited)\s*(?:rs\.?|inr|₹)?\s*(\d+(?:\.\d{1,2})?)/i);
        if (paymentMatch && paymentMatch[1]) {
            const pVal = parseFloat(paymentMatch[1]);
            if (!Number.isNaN(pVal) && pVal > 0) candidateAmounts.push(pVal);
        }

        const decimalMatches = cleanStr.match(/(\d+\.\d{1,2})/g);
        if (decimalMatches && decimalMatches.length > 0) {
            for (const m of decimalMatches) {
                const val = parseFloat(m);
                if (!Number.isNaN(val) && val > 0) candidateAmounts.push(val);
            }
        }

        if (candidateAmounts.length === 0 && isLikelyPayment) {
            const intMatches = cleanStr.match(/\b(\d{2,6})\b/g);
            if (intMatches && intMatches.length > 0) {
                const val = parseFloat(intMatches[0]);
                if (!Number.isNaN(val) && val > 0) candidateAmounts.push(val);
            }
        }

        if (candidateAmounts.length > 0) {
            detectedAmount = candidateAmounts[0];
        }

        console.log(`[DETECTED AMOUNT] ₹${detectedAmount}${rrn ? ` | RRN: ${rrn}` : ''}`);
        let matchedOrder = null;

        if (candidateAmounts.length > 0 && isLikelyPayment && !isSettlementOrOffer) {
            for (const amt of candidateAmounts) {
                for (let [ordId, ordData] of activeOrders.entries()) {
                    if (ordData.status === 'PENDING' && !ordData.delivered) {
                        if ((now - ordData.createdAt) <= ORDER_VALIDITY_MS) {
                            if (Math.abs(ordData.exactAmount - amt) < 0.01) {
                                matchedOrder = { ordId, ordData, matchedAmt: amt };
                                break;
                            }
                        }
                    }
                }
                if (matchedOrder) break;
            }

            if (matchedOrder) {
                console.log(`[MATCH FOUND] Order: ${matchedOrder.ordId} (UID: ${matchedOrder.ordData.uid}) verified with ₹${matchedOrder.matchedAmt}`);
                const deliveryResult = await deliverCoinsToUser(matchedOrder.ordData.uid, matchedOrder.ordData.coins, matchedOrder.ordId);

                matchedOrder.ordData.status = 'PAID';
                matchedOrder.ordData.delivered = true;
                matchedOrder.ordData.deliveredOk = Boolean(deliveryResult && deliveryResult.ok);
                matchedOrder.ordData.paidAt = Date.now();
                matchedOrder.ordData.rrn = rrn || null;
                if (rrn) processedRrns.add(rrn);
            }
        }

        return res.status(200).json({ status: true, matched: Boolean(matchedOrder), amount: detectedAmount, rrn });
    } catch (err) {
        console.error("Webhook processing error:", err);
        return res.status(500).json({ status: false });
    }
});

// 5. Polling Endpoint
app.get('/api/check-order-status', (req, res) => {
    const { orderId } = req.query;
    if (!orderId || !activeOrders.has(orderId)) return res.json({ status: 'NOT_FOUND' });
    const ord = activeOrders.get(orderId);
    return res.json({ status: ord.status, delivered: ord.delivered, deliveredOk: ord.deliveredOk });
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
