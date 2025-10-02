const express = require('express');
const axios = require('axios');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(cors());

const PORT = process.env.PORT || 3000;

// M-Pesa credentials from environment variables
const CONSUMER_KEY = process.env.MPESA_CONSUMER_KEY;
const CONSUMER_SECRET = process.env.MPESA_CONSUMER_SECRET;
const BUSINESS_SHORT_CODE = process.env.MPESA_SHORTCODE;
const PASSKEY = process.env.MPESA_PASSKEY;
const CALLBACK_URL = process.env.CALLBACK_URL;

// Generate timestamp in format YYYYMMDDHHmmss
const getTimestamp = () => {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  const second = String(date.getSeconds()).padStart(2, '0');
  return `${year}${month}${day}${hour}${minute}${second}`;
};

// Generate password
const getPassword = (timestamp) => {
  const data = BUSINESS_SHORT_CODE + PASSKEY + timestamp;
  return Buffer.from(data).toString('base64');
};

// Get OAuth access token
const getAccessToken = async () => {
  const auth = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString('base64');
  
  try {
    const response = await axios.get(
      'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
      {
        headers: {
          Authorization: `Basic ${auth}`
        }
      }
    );
    return response.data.access_token;
  } catch (error) {
    console.error('Error getting access token:', error.response?.data || error.message);
    throw error;
  }
};

// STK Push endpoint
app.post('/mpesa/stkpush', async (req, res) => {
  const { phoneNumber, phone, amount, accountReference, transactionDesc } = req.body;

  // Support both phoneNumber and phone field names
  const phoneNum = phoneNumber || phone;

  if (!phoneNum || !amount) {
    return res.status(400).json({
      success: false,
      message: 'Phone number and amount are required'
    });
  }

  // Format phone number (ensure it starts with 254)
  let formattedPhone = phoneNum.toString().replace(/\s+/g, '');
  if (formattedPhone.startsWith('0')) {
    formattedPhone = '254' + formattedPhone.substring(1);
  } else if (formattedPhone.startsWith('+254')) {
    formattedPhone = formattedPhone.substring(1);
  } else if (!formattedPhone.startsWith('254')) {
    formattedPhone = '254' + formattedPhone;
  }

  const timestamp = getTimestamp();
  const password = getPassword(timestamp);

  const maxRetries = 2;
  let retryCount = 0;

  while (retryCount <= maxRetries) {
    try {
      const accessToken = await getAccessToken();

      const stkPushData = {
        BusinessShortCode: BUSINESS_SHORT_CODE,
        Password: password,
        Timestamp: timestamp,
        TransactionType: 'CustomerPayBillOnline',
        Amount: Math.ceil(amount),
        PartyA: formattedPhone,
        PartyB: BUSINESS_SHORT_CODE,
        PhoneNumber: formattedPhone,
        CallBackURL: CALLBACK_URL,
        AccountReference: accountReference || 'Payment',
        TransactionDesc: transactionDesc || 'Payment for services'
      };

      const response = await axios.post(
        'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
        stkPushData,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );

      res.json({
        success: true,
        message: 'STK push sent successfully',
        data: response.data
      });
      return; // Exit if successful

    } catch (error) {
      const errorData = error.response?.data;
      
      // Check if it's a "system busy" error
      if (errorData?.errorCode === '500.003.02' && retryCount < maxRetries) {
        console.log(`Retry ${retryCount + 1}/${maxRetries} after "system busy" error...`);
        retryCount++;
        await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 seconds
        continue;
      }
      
      // If not retryable or max retries reached, return error
      console.error('STK Push Error:', errorData || error.message);
      
      let userMessage = 'Failed to initiate STK push';
      
      if (errorData?.errorCode === '500.003.02') {
        userMessage = 'M-Pesa system is busy. Please try again in 2-5 minutes.';
      } else if (errorData?.errorMessage) {
        userMessage = errorData.errorMessage;
      }
      
      res.status(500).json({
        success: false,
        message: userMessage,
        ResponseCode: '1',
        ResponseDescription: userMessage,
        error: errorData || error.message
      });
      return;
    }
  }
});

// Callback endpoint for M-Pesa
app.post('/mpesa/callback', (req, res) => {
  console.log('--- M-Pesa Callback ---');
  console.log(JSON.stringify(req.body, null, 2));

  const callbackData = req.body.Body?.stkCallback;

  if (callbackData) {
    const { ResultCode, ResultDesc, CheckoutRequestID } = callbackData;

    if (ResultCode === 0) {
      console.log('Payment successful:', CheckoutRequestID);
      // Handle successful payment here (update database, etc.)
    } else {
      console.log('Payment failed:', ResultDesc);
      // Handle failed payment here
    }
  }

  // Always respond with 200 to acknowledge receipt
  res.json({ ResultCode: 0, ResultDesc: 'Success' });
});

// Query STK Push transaction status
app.post('/mpesa/stkquery', async (req, res) => {
  const { checkoutRequestId } = req.body;

  if (!checkoutRequestId) {
    return res.status(400).json({
      success: false,
      message: 'CheckoutRequestID is required'
    });
  }

  const timestamp = getTimestamp();
  const password = getPassword(timestamp);

  try {
    const accessToken = await getAccessToken();

    const queryData = {
      BusinessShortCode: BUSINESS_SHORT_CODE,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId
    };

    const response = await axios.post(
      'https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query',
      queryData,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );

    res.json({
      success: true,
      data: response.data
    });

  } catch (error) {
    console.error('Query Error:', error.response?.data || error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to query transaction',
      error: error.response?.data || error.message
    });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'OK', message: 'M-Pesa server is running' });
});

app.listen(PORT, () => {
  console.log(`M-Pesa server running on port ${PORT}`);
  console.log(`Callback URL: ${CALLBACK_URL}`);
});