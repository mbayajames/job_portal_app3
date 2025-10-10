const express = require('express');
const app = express();
const cors = require('cors');

const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:63047',
  /^http:\/\/localhost:\d+$/
];

app.use(cors({
  origin: function(origin, callback) {
    if (!origin) return callback(null, true);
    
    const isAllowed = allowedOrigins.some(allowed => {
      if (typeof allowed === 'string') return allowed === origin;
      if (allowed instanceof RegExp) return allowed.test(origin);
      return false;
    });
    
    if (isAllowed) {
      callback(null, true);
    } else {
      console.warn(`CORS blocked origin: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  credentials: true
}));

app.use(express.json());

const axios = require('axios');
const base64 = require('base-64');
require('dotenv').config();

const admin = require('firebase-admin');

try {
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert({
        "type": "service_account",
        "project_id": "jobportalapp-34abb",
        "private_key_id": process.env.FIREBASE_PRIVATE_KEY_ID,
        "private_key": process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
        "client_email": process.env.FIREBASE_CLIENT_EMAIL,
        "client_id": process.env.FIREBASE_CLIENT_ID,
        "auth_uri": "https://accounts.google.com/o/oauth2/auth",
        "token_uri": "https://oauth2.googleapis.com/token",
        "auth_provider_x509_cert_url": "https://www.googleapis.com/oauth2/v1/certs",
        "client_x509_cert_url": process.env.FIREBASE_CLIENT_CERT_URL
      }),
      databaseURL: "https://jobportalapp-34abb.firebaseio.com"
    });
    console.log('✅ Firebase initialized successfully');
  }
} catch (error) {
  console.error('❌ Firebase initialization error:', error.message);
}

const db = admin.firestore();

const consumerKey = process.env.MPESA_CONSUMER_KEY;
const consumerSecret = process.env.MPESA_CONSUMER_SECRET;
const shortcode = process.env.MPESA_SHORTCODE;
const passkey = process.env.MPESA_PASSKEY;
const callbackUrl = process.env.CALLBACK_URL;

const apiBaseUrl = 'https://sandbox.safaricom.co.ke';

let accessToken = null;
let tokenExpiry = null;

const pendingRequests = new Map();

// FIXED: Correct timestamp generation
function generateTimestamp() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');
  
  return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

async function getAccessToken() {
  if (accessToken && tokenExpiry && Date.now() < tokenExpiry) {
    return accessToken;
  }

  const url = `${apiBaseUrl}/oauth/v1/generate?grant_type=client_credentials`;
  const auth = base64.encode(`${consumerKey}:${consumerSecret}`);
  
  try {
    const res = await axios.get(url, { 
      headers: { 
        Authorization: `Basic ${auth}` 
      } 
    });
    
    accessToken = res.data.access_token;
    tokenExpiry = Date.now() + (50 * 60 * 1000);
    
    return accessToken;
  } catch (error) {
    console.error('Token Generation Error:', error.response?.data || error.message);
    throw new Error('Failed to generate access token');
  }
}

app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.path} - Origin: ${req.headers.origin}`);
  next();
});

app.post('/mpesa/stkpush', async (req, res) => {
  try {
    console.log('STK Push Request:', req.body);
    
    const { phoneNumber, amount, accountReference, transactionDesc } = req.body;
    
    if (!phoneNumber || !amount) {
      return res.status(400).json({ 
        success: false, 
        message: 'Phone number and amount are required' 
      });
    }

    let formattedPhone = phoneNumber.toString().trim();
    if (formattedPhone.startsWith('0')) {
      formattedPhone = '254' + formattedPhone.substring(1);
    } else if (formattedPhone.startsWith('+254')) {
      formattedPhone = formattedPhone.substring(1);
    } else if (!formattedPhone.startsWith('254')) {
      formattedPhone = '254' + formattedPhone;
    }

    const requestKey = `${formattedPhone}_${amount}_${accountReference}`;
    const existingRequest = pendingRequests.get(requestKey);
    
    if (existingRequest && Date.now() - existingRequest < 60000) {
      console.log('Duplicate request blocked:', requestKey);
      return res.status(429).json({
        success: false,
        message: 'Duplicate request. Please wait before trying again.',
        retryAfter: 60
      });
    }
    
    pendingRequests.set(requestKey, Date.now());
    setTimeout(() => pendingRequests.delete(requestKey), 60000);

    const token = await getAccessToken();
    const timestamp = generateTimestamp();
    const password = base64.encode(`${shortcode}${passkey}${timestamp}`);
    
    const url = `${apiBaseUrl}/mpesa/stkpush/v1/processrequest`;
    
    const data = {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      Amount: amount,
      PartyA: formattedPhone,
      PartyB: shortcode,
      PhoneNumber: formattedPhone,
      CallBackURL: callbackUrl,
      AccountReference: accountReference || 'JobPayment',
      TransactionDesc: transactionDesc || 'Payment for job service',
    };

    console.log('Sending STK Push with data:', { ...data, Password: '***', Timestamp: timestamp });

    const response = await axios.post(url, data, { 
      headers: { 
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });

    console.log('M-Pesa Response:', response.data);

    try {
      const transactionData = {
        checkoutRequestId: response.data.CheckoutRequestID,
        merchantRequestId: response.data.MerchantRequestID,
        phoneNumber: formattedPhone,
        originalPhoneNumber: phoneNumber,
        amount: amount,
        accountReference: accountReference || 'JobPayment',
        transactionDesc: transactionDesc || 'Payment for job service',
        status: 'PENDING',
        initiatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        responseCode: response.data.ResponseCode,
        responseDescription: response.data.ResponseDescription,
        customerMessage: response.data.CustomerMessage
      };

      await db.collection('mpesa_transactions').doc(response.data.CheckoutRequestID).set(transactionData);
      console.log('✅ Transaction saved to Firestore');
    } catch (firestoreError) {
      console.error('❌ Firestore save error:', firestoreError.message);
    }

    res.json({ 
      success: true, 
      message: 'STK push sent successfully', 
      data: {
        checkoutRequestId: response.data.CheckoutRequestID,
        merchantRequestId: response.data.MerchantRequestID,
        customerMessage: response.data.CustomerMessage,
        responseCode: response.data.ResponseCode,
        responseDescription: response.data.ResponseDescription
      }
    });

  } catch (error) {
    console.error('STK Push Error:', error.response?.data || error.message);
    res.status(500).json({ 
      success: false, 
      message: error.response?.data?.errorMessage || error.message,
      errorCode: error.response?.data?.requestId || 'UNKNOWN_ERROR'
    });
  }
});

app.post('/mpesa/stkquery', async (req, res) => {
  try {
    const { checkoutRequestId } = req.body;
    
    if (!checkoutRequestId) {
      return res.status(400).json({ 
        success: false, 
        message: 'Checkout Request ID is required' 
      });
    }

    const token = await getAccessToken();
    const timestamp = generateTimestamp();
    const password = base64.encode(`${shortcode}${passkey}${timestamp}`);
    const url = `${apiBaseUrl}/mpesa/stkpushquery/v1/query`;
    
    const data = {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    };

    const response = await axios.post(url, data, { 
      headers: { 
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });

    res.json({ success: true, data: response.data });
  } catch (error) {
    console.error('STK Query Error:', error.response?.data || error.message);
    res.status(500).json({ 
      success: false, 
      message: error.response?.data?.errorMessage || error.message 
    });
  }
});

app.get('/mpesa/status/:checkoutRequestId', async (req, res) => {
  try {
    const checkoutRequestId = req.params.checkoutRequestId;
    
    const token = await getAccessToken();
    const timestamp = generateTimestamp();
    const password = base64.encode(`${shortcode}${passkey}${timestamp}`);
    const url = `${apiBaseUrl}/mpesa/stkpushquery/v1/query`;
    
    const data = {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    };

    const response = await axios.post(url, data, { 
      headers: { 
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });

    const mpesaData = response.data;
    let status = 'PENDING';
    const resultCode = mpesaData.ResultCode || '-1';

    if (resultCode === '0') {
      status = 'SUCCESS';
    } else if (['1032', '1', '2001', '1031'].includes(resultCode)) {
      status = 'FAILED';
    } else if (resultCode === '1037') {
      status = 'TIMEOUT';
    }

    let txData = {
      checkoutRequestId,
      merchantRequestId: mpesaData.MerchantRequestID || '',
      status,
      resultCode,
      resultDesc: mpesaData.ResultDesc || 'Unknown',
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    if (status === 'SUCCESS' && mpesaData.CallbackMetadata?.Item) {
      mpesaData.CallbackMetadata.Item.forEach(item => {
        switch (item.Name) {
          case 'Amount': txData.amount = item.Value; break;
          case 'MpesaReceiptNumber': txData.mpesaReceiptNumber = item.Value; break;
          case 'TransactionDate': txData.transactionDate = item.Value; break;
          case 'PhoneNumber': txData.phoneNumber = item.Value; break;
        }
      });
      
      try {
        await db.collection('mpesa_transactions').doc(checkoutRequestId).set(txData, { merge: true });
      } catch (firestoreError) {
        console.error('Firestore update error:', firestoreError.message);
      }
    }

    res.json({ success: true, data: txData });

  } catch (error) {
    console.error('Status Check Error:', error.response?.data || error.message);
    res.json({
      success: true,
      data: { 
        checkoutRequestId: req.params.checkoutRequestId,
        status: 'PENDING', 
        resultCode: -1, 
        resultDesc: 'Transaction still processing'
      },
    });
  }
});

app.post('/mpesa/callback', (req, res) => {
  res.status(200).json({ ResultCode: 0, ResultDesc: "Success" });
  processCallback(req.body).catch(console.error);
});

async function processCallback(callbackData) {
  try {
    console.log('M-Pesa Callback:', JSON.stringify(callbackData, null, 2));
    
    if (!callbackData.Body?.stkCallback) return;

    const callback = callbackData.Body.stkCallback;
    const checkoutRequestId = callback.CheckoutRequestID;
    
    let status = callback.ResultCode === 0 ? 'SUCCESS' : 
                 callback.ResultCode === 1032 ? 'CANCELLED' : 'FAILED';
    
    let txData = {
      checkoutRequestId,
      merchantRequestId: callback.MerchantRequestID,
      resultCode: callback.ResultCode,
      resultDesc: callback.ResultDesc,
      status,
      callbackReceived: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    if (status === 'SUCCESS' && callback.CallbackMetadata?.Item) {
      callback.CallbackMetadata.Item.forEach(item => {
        switch (item.Name) {
          case 'Amount': txData.amount = item.Value; break;
          case 'MpesaReceiptNumber': txData.mpesaReceiptNumber = item.Value; break;
          case 'TransactionDate': txData.transactionDate = item.Value; break;
          case 'PhoneNumber': txData.phoneNumber = item.Value; break;
        }
      });
    }
    
    await db.collection('mpesa_transactions').doc(checkoutRequestId).set(txData, { merge: true });
    console.log(`✅ Transaction ${checkoutRequestId} updated: ${status}`);
  } catch (error) {
    console.error('Callback Processing Error:', error);
  }
}

app.get('/mpesa/transactions', async (req, res) => {
  try {
    const { phoneNumber, limit = 10 } = req.query;
    let query = db.collection('mpesa_transactions').orderBy('initiatedAt', 'desc').limit(parseInt(limit));
    
    if (phoneNumber) {
      let formattedPhone = phoneNumber.toString().trim();
      if (formattedPhone.startsWith('0')) {
        formattedPhone = '254' + formattedPhone.substring(1);
      } else if (formattedPhone.startsWith('+254')) {
        formattedPhone = formattedPhone.substring(1);
      }
      query = query.where('phoneNumber', '==', formattedPhone);
    }
    
    const snapshot = await query.get();
    const transactions = [];
    snapshot.forEach(doc => {
      const data = doc.data();
      transactions.push({
        id: doc.id,
        ...data,
        initiatedAt: data.initiatedAt?.toDate?.() || data.initiatedAt,
        updatedAt: data.updatedAt?.toDate?.() || data.updatedAt
      });
    });
    
    res.json({ success: true, data: transactions });
  } catch (error) {
    console.error('Get Transactions Error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

app.get('/', (req, res) => {
  res.json({ 
    success: true, 
    message: 'M-Pesa API Server is running',
    project: 'jobportalapp-34abb',
    environment: 'sandbox',
    cors: 'enabled for all localhost ports'
  });
});

app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Endpoint not found' });
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`🚀 Server running on port ${port}`);
  console.log(`📞 Callback URL: ${callbackUrl}`);
  console.log(`🔧 CORS Enabled for all localhost ports`);
});