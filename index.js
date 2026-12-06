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

// सभी प्लान्स की सख्त मैपिंग
const COIN_PLANS = {
    // छोटे प्लान्स (4-Step Rotation: BharatPe, Slice, BharatPe, GPay)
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
let paymentCounter = 0;
const ORDER_VALIDITY_MS = 300 * 1000;

// 5 मिनट से पुराने पेंडिंग ऑर्डर्स हटाने का हेल्पर
function cleanupExpiredOrders(now = Date.now()) {
    for (let [ordId, ordData] of activeOrders.entries()) {
        if ((now - ordData.createdAt) > ORDER_VALIDITY_MS) {
            activeOrders.delete(ordId);
        }
    }
}

// ऑर्डर का मौजूदा स्टेटस निकालने का हेल्पर (5 मिनट बाद अपने आप UNSUCCESSFUL)
function getEffectiveOrderStatus(ordData, now = Date.now()) {
    if (ordData.status === 'PAID') return 'PAID';
    if ((now - ordData.createdAt) > ORDER_VALIDITY_MS) {
        ordData.status = 'UNSUCCESSFUL';
        return 'UNSUCCESSFUL';
    }
    return 'PAYMENT PENDING';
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

        let assignedGateway = 'BHARATPE';
        let selectedLargeUpi = '';

        if (baseAmt >= 3000) {
            assignedGateway = 'LARGE_UPI';
            selectedLargeUpi = LARGE_PAYMENT_UPIS[largePaymentIndex];
            largePaymentIndex = (largePaymentIndex + 1) % LARGE_PAYMENT_UPIS.length;
        } else {
            // 4-Step Rotation: BharatPe, Slice, BharatPe, GPay
            const rotationSequence = ['BHARATPE', 'SLICE', 'BHARATPE', 'GPAY'];
            assignedGateway = rotationSequence[paymentCounter % rotationSequence.length];
            paymentCounter = (paymentCounter + 1) % rotationSequence.length;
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
            upiUsed: selectedLargeUpi
        });

        console.log(`[ORDER CREATED] ID: ${orderId} | UID: ${cleanUid} | Gateway: ${assignedGateway} | UPI: ${selectedLargeUpi || assignedGateway} | Pay Amount: ₹${exactAmount} | Coins: ${coins}`);
        return res.json({ 
            success: true, 
            orderId: orderId, 
            exactAmount: exactAmount, 
            gateway: assignedGateway,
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
            return response.data;
        } catch (error) {
            const errData = error.response ? error.response.data : error.message;
            console.error(`Coin delivery attempt ${attempt} failed:`, errData);

            const isTooFrequent = error.response && error.response.data && 
                JSON.stringify(error.response.data).includes('too frequent');

            if (attempt < retries && (isTooFrequent || (error.response && error.response.status >= 400))) {
                console.log(`Retrying delivery in 2 seconds (Attempt ${attempt + 1}/${retries})...`);
                await new Promise(resolve => setTimeout(resolve, 2000));
            } else {
                return error.response ? error.response.data : { status: 400, message: "Delivery failed" };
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

// 4. Unified Webhook (Advanced Flexible Amount Parser + Non-Payment Filter)
app.post(['/webhook', '/api/sms-webhook', '/api/payment-webhook', '/api/supermoney-webhook'], async (req, res) => {
    try {
        console.log("================== PAYMENT WEBHOOK HIT ==================");
        const now = Date.now();
        cleanupExpiredOrders(now);
        
        const rawMessage = req.body.message || req.body.text || req.body.body || req.body.msg || req.body.key || req.body.content || "";
        const rawTitle = req.body.title || req.body.not_title || "";

        const messageText = normalizeFancyText(rawMessage);
        const titleText = normalizeFancyText(rawTitle);

        console.log("Notification Message:", messageText);
        console.log("Notification Title:", titleText);

        if (messageText.toLowerCase().includes("sensitive notification content hidden")) {
            console.warn("[WARNING] Phone notification content is hidden! Enable full notification text in phone settings.");
        }

        const combinedText = `${titleText} ${messageText}`;
        const lowerCombined = combinedText.toLowerCase();
        if (!combinedText.trim()) return res.status(200).json({ status: false });

        // ऑफ़र / सेटलमेंट / प्रमोशन जैसे नॉन-पेमेंट अलर्ट्स को छांटने के लिए कीवर्ड चेक
        const isLikelyPayment = /(received|credited|paid|rupees|rs\.?|₹|payment|upi|sent you|collected|txn)/i.test(lowerCombined);
        const isSettlementOrOffer = /(settlement\s*(initiated|processed|done)|offer|cashback|reward|discount|win\s*upto|loan|kyc)/i.test(lowerCombined);

        let detectedAmount = 0;
        const cleanStr = combinedText.replace(/[,]/g, '');
        const candidateAmounts = [];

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
            detectedAmount = candidateAmounts[candidateAmounts.length - 1];
        }

        console.log(`[DETECTED AMOUNT] ₹${detectedAmount}`);

        if (candidateAmounts.length > 0 && isLikelyPayment && !isSettlementOrOffer) {
            let matchedOrder = null;

            // सबसे पहले उन अमाउंट्स को देखें जो किसी एक्टिव पेंडिंग ऑर्डर से मेल खाते हैं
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
                matchedOrder.ordData.status = 'PAID';
                matchedOrder.ordData.delivered = true;
                console.log(`[MATCH FOUND] Order: ${matchedOrder.ordId} (UID: ${matchedOrder.ordData.uid}) verified with ₹${matchedOrder.matchedAmt}`);
                
                await deliverCoinsToUser(matchedOrder.ordData.uid, matchedOrder.ordData.coins, matchedOrder.ordId);
            }
        } else if (isSettlementOrOffer) {
            console.log("[IGNORED] Non-payment / Offer / Settlement notification skipped.");
        }

        return res.status(200).json({ status: true, amount: detectedAmount });
    } catch (err) {
        console.error("Webhook processing error:", err);
        return res.status(500).json({ status: false });
    }
});

// 5. Polling Endpoint
app.get('/api/check-order-status', (req, res) => {
    const { orderId } = req.query;
    if (!orderId || !activeOrders.has(orderId)) return res.json({ status: 'NOT_FOUND' });
    const ordData = activeOrders.get(orderId);
    const effective = getEffectiveOrderStatus(ordData);
    return res.json({ status: effective === 'PAYMENT PENDING' ? 'PENDING' : effective });
});

// 6. Live Orders Tracker Page (/orders)
app.get('/orders', (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="hi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Live Orders Tracker</title>
  <style>
    body { font-family: sans-serif; background: #f3f4f6; margin: 0; padding: 14px; color: #111827; }
    .top-bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 8px; }
    h2 { font-size: 18px; color: #1e40af; margin: 0; }
    button { background: #2563eb; color: #fff; border: none; padding: 8px 14px; border-radius: 8px; font-weight: bold; cursor: pointer; }
    .order-list { display: flex; flex-direction: column; gap: 8px; }
    .order-row { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
    .row-main { display: flex; justify-content: space-between; align-items: center; font-weight: bold; }
    .row-sub { display: flex; justify-content: space-between; color: #4b5563; font-size: 11.5px; flex-wrap: wrap; gap: 6px; }
    .badge-pending { color: #d97706; background: #fef3c7; padding: 2px 8px; border-radius: 999px; font-size: 11px; }
    .badge-paid { color: #059669; background: #d1fae5; padding: 2px 8px; border-radius: 999px; font-size: 11px; }
    .badge-failed { color: #dc2626; background: #fee2e2; padding: 2px 8px; border-radius: 999px; font-size: 11px; }
  </style>
</head>
<body>
  <div class="top-bar">
    <h2>📋 Orders List</h2>
    <button onclick="loadOrders()">🔄 Refresh</button>
  </div>
  <div id="orderList" class="order-list">Loading...</div>

  <script>
    function renderBadge(status) {
      if (status === 'PAID') return '<span class="badge-paid">PAID</span>';
      if (status === 'UNSUCCESSFUL') return '<span class="badge-failed">UNSUCCESSFUL</span>';
      return '<span class="badge-pending">PAYMENT PENDING</span>';
    }

    function loadOrders() {
      fetch('/api/orders-list')
        .then(r => r.json())
        .then(data => {
          const box = document.getElementById('orderList');
          if (!data.orders || data.orders.length === 0) {
            box.innerHTML = '<div class="order-row">अभी कोई ऑर्डर नहीं बना है।</div>';
            return;
          }
          box.innerHTML = data.orders.map(o => \`
            <div class="order-row">
              <div class="row-main">
                <span>UID: \${o.uid} | ₹\${o.exactAmount} (Plan ₹\${o.baseAmount})</span>
                \${renderBadge(o.liveStatus)}
              </div>
              <div class="row-sub">
                <span>Order: \${o.orderId}</span>
                <span>Coins: \${o.coins}</span>
                <span>Time: \${new Date(o.createdAt).toLocaleString('en-IN')}</span>
              </div>
            </div>
          \`).join('');
        });
    }

    loadOrders();
    setInterval(loadOrders, 4000);
  </script>
</body>
</html>
    `);
});

// ऑर्डर लिस्ट का JSON API
app.get('/api/orders-list', (req, res) => {
    const now = Date.now();
    cleanupExpiredOrders(now);
    const list = [];
    for (let [ordId, ordData] of activeOrders.entries()) {
        list.push({
            orderId: ordId,
            uid: ordData.uid,
            baseAmount: ordData.baseAmount,
            exactAmount: ordData.exactAmount,
            coins: ordData.coins,
            createdAt: ordData.createdAt,
            liveStatus: getEffectiveOrderStatus(ordData, now)
        });
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    res.json({ orders: list });
});

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
