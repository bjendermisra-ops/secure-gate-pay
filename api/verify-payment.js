import Razorpay from 'razorpay';
import admin from 'firebase-admin';
import https from 'https';

// Helper function to send email securely via Resend REST API using Node.js core https module [5]
function sendResendEmail(apiKey, email, subject, htmlContent) {
    return new Promise((resolve, reject) => {
        const payloadData = JSON.stringify({
            from: 'ISKCON Bhuvaikuntha <seva@iskconhadapsar.online>', // Live verified professional sender domain [5]
            to: [email],
            subject: subject,
            html: htmlContent
        });

        const options = {
            hostname: 'api.resend.com',
            port: 443,
            path: '/emails',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
                'Content-Length': Buffer.byteLength(payloadData)
            }
        };

        const req = https.request(options, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(body);
                } else {
                    reject(new Error(`Resend API returned status code ${res.statusCode}: ${body}`));
                }
            });
        });

        req.on('error', (err) => {
            reject(err);
        });

        req.write(payloadData);
        req.end();
    });
}

export default async function handler(req, res) {
    // Dynamic CORS Setup
    const origin = req.headers.origin ? req.headers.origin : '*';
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    // Strict Environment Variable Validation
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
        return res.status(500).json({ 
            error: 'Razorpay API keys (RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET) are missing in secure-gate-pay Vercel project environment variables!' 
        });
    }

    if (!process.env.FIREBASE_PROJECT_ID || !process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) {
        return res.status(500).json({ 
            error: 'Firebase credentials (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, or FIREBASE_PRIVATE_KEY) are missing in secure-gate-pay Vercel project environment variables!' 
        });
    }

    try {
        const { payment_id, name, amount, seva, phone, email } = req.method === 'POST' ? req.body : req.query;

        if (!payment_id || !name || !amount) {
            return res.status(400).json({ error: 'आवश्यक पैरामीटर (payment_id/UTR, नाम, राशि) गायब हैं।' });
        }

        const cleanIdentifier = payment_id.trim();
        const decodedName = decodeURIComponent(name).trim();
        const decodedSeva = seva ? decodeURIComponent(seva).trim() : 'General Donation';
        const expectedAmountPaise = Number(amount) * 100;

        // Robust Firebase Private Key Parsing
        let privateKey = process.env.FIREBASE_PRIVATE_KEY || '';
        if (privateKey.startsWith('"') && privateKey.endsWith('"')) {
            privateKey = privateKey.slice(1, -1);
        }
        privateKey = privateKey.replace(/\\n/g, '\n');

        // Initialize Firebase Admin securely
        if (!admin.apps.length) {
            admin.initializeApp({
                credential: admin.credential.cert({
                    projectId: process.env.FIREBASE_PROJECT_ID,
                    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
                    privateKey: privateKey,
                })
            });
        }
        const db = admin.firestore();
        const donationsRef = db.collection('donations');

        // --- SCAM PROOF CHECK 1: Firestore Duplication Detection ---
        const directDoc = await donationsRef.doc(cleanIdentifier).get();
        if (directDoc.exists) {
            return res.status(400).json({ 
                error: 'यह ट्रांजेक्शन पहले से ही सफलतापूर्वक क्लेम किया जा चुका है! आप एक ही पेमेंट को दोबारा ऐड नहीं कर सकते।' 
            });
        }

        const queryByPaymentId = await donationsRef.where('paymentId', '==', cleanIdentifier).get();
        if (!queryByPaymentId.empty) {
            return res.status(400).json({ 
                error: 'यह भुगतान आईडी पहले से ही सिस्टम में रजिस्टर्ड है!' 
            });
        }

        const queryByUtr = await donationsRef.where('utr_number', '==', cleanIdentifier).get();
        if (!queryByUtr.empty) {
            return res.status(400).json({ 
                error: 'यह UTR नंबर पहले से ही क्लेम किया जा चुका है! कृपया कोई अन्य वास्तविक UTR दर्ज करें।' 
            });
        }

        const instance = new Razorpay({
            key_id: process.env.RAZORPAY_KEY_ID,
            key_secret: process.env.RAZORPAY_KEY_SECRET,
        });

        let targetPayment = null;
        let finalUtrNumber = '';
        
        // Detailed error states for precise logging
        let matchedUtrButWrongAmount = false;
        let matchedUtrButPending = false;
        let pendingStatus = '';

        if (cleanIdentifier.startsWith('pay_')) {
            // Flow A: Direct Razorpay ID Lookup [4]
            try {
                const payment = await instance.payments.fetch(cleanIdentifier);
                const isSuccess = payment.status === 'captured' || payment.status === 'authorized';
                const matchesAmount = Number(payment.amount) === expectedAmountPaise;

                if (isSuccess && matchesAmount) {
                    targetPayment = payment;
                    if (payment.acquirer_data) {
                        finalUtrNumber = payment.acquirer_data.rrn || 
                                         payment.acquirer_data.upi_transaction_id || 
                                         payment.acquirer_data.bank_transaction_id || '';
                    }
                } else if (isSuccess && !matchesAmount) {
                    matchedUtrButWrongAmount = true;
                } else if (!isSuccess && matchesAmount) {
                    matchedUtrButPending = true;
                    pendingStatus = payment.status;
                }
            } catch (fetchError) {
                console.error("Razorpay Fetch Error:", fetchError);
            }
        } else {
            // Flow B: Manual UTR Verification with Detailed Mismatch Parsing [4]
            try {
                const paymentsList = await instance.payments.all({ count: 100 });
                if (paymentsList && paymentsList.items) {
                    for (const p of paymentsList.items) {
                        const acquirer = p.acquirer_data || {};
                        const utrOk = acquirer.rrn === cleanIdentifier || 
                                      acquirer.upi_transaction_id === cleanIdentifier || 
                                      acquirer.bank_transaction_id === cleanIdentifier ||
                                      p.id === cleanIdentifier;

                        if (utrOk) {
                            const isSuccess = p.status === 'captured' || p.status === 'authorized';
                            const matchesAmount = Number(p.amount) === expectedAmountPaise;

                            if (isSuccess && matchesAmount) {
                                targetPayment = p;
                                finalUtrNumber = cleanIdentifier;
                                break;
                            } else if (isSuccess && !matchesAmount) {
                                matchedUtrButWrongAmount = true;
                            } else if (!isSuccess && matchesAmount) {
                                matchedUtrButPending = true;
                                pendingStatus = p.status;
                            }
                        }
                    }
                }
            } catch (listError) {
                console.error("Razorpay List Scan Error:", listError);
            }
        }

        // --- SCAM PROOF CHECK 2: Specific Error Codes returned for User UI Clarity ---
        if (!targetPayment) {
            if (matchedUtrButWrongAmount) {
                return res.status(400).json({ 
                    error: 'यह UTR नंबर पेमेंट गेटवे में मिल गया है, लेकिन आपके द्वारा दर्ज की गई राशि (Amount) मैच नहीं हो रही है। कृपया सटीक भुगतान राशि दर्ज करें।' 
                });
            }
            if (matchedUtrButPending) {
                return res.status(400).json({ 
                    error: `यह पेमेंट मिल गई है, लेकिन इसका स्टेटस अभी सफल (Captured) नहीं हुआ है। वर्तमान स्टेटस '${pendingStatus}' है। कृपया सफल होने तक प्रतीक्षा करें।` 
                });
            }
            return res.status(400).json({ 
                error: 'दर्ज किया गया UTR नंबर हमारे पेमेंट गेटवे रिकॉर्ड में नहीं मिला। कृपया सुनिश्चित करें कि भुगतान सफल हो चुका है और आपने सही 12-अंकों का UPI Ref / UTR दर्ज किया है।' 
            });
        }

        // Double check base real document ID (targetPayment.id) to prevent duplicate claims
        const realDoc = await donationsRef.doc(targetPayment.id).get();
        if (realDoc.exists) {
            return res.status(400).json({ 
                error: 'यह मूल ट्रांजेक्शन पहले से ही सफलतापूर्वक क्लेम किया जा चुका है!' 
            });
        }

        let donorEmail = targetPayment.email || email || '';
        let donorPhone = targetPayment.contact || phone || 'N/A';

        if (targetPayment.payment_link_id) {
            try {
                const paymentLink = await instance.paymentLink.fetch(targetPayment.payment_link_id);
                if (paymentLink && paymentLink.notes) {
                    if (paymentLink.notes.real_email) donorEmail = paymentLink.notes.real_email;
                    if (paymentLink.notes.real_phone) donorPhone = paymentLink.notes.real_phone;
                }
            } catch (linkError) {
                console.warn("Failed to fetch Payment Link metadata notes, using fallback:", linkError);
            }
        }

        if (!donorEmail || donorEmail.includes('void@razorpay.com') || donorEmail.includes('razorpay.com')) {
            donorEmail = email || '';
        }

        // Server-to-server secure write to Firebase Firestore
        await donationsRef.doc(targetPayment.id).set({
            name: decodedName,
            amount: Number(amount),
            seva: decodedSeva,
            paymentId: targetPayment.id,
            utr_number: finalUtrNumber, // Saved to completely prevent double claim scams
            method: targetPayment.method || 'UPI',
            contact: donorPhone,
            email: donorEmail,
            date: admin.firestore.FieldValue.serverTimestamp(),
            verified_via: cleanIdentifier.startsWith('pay_') ? 'auto_verification' : 'manual_utr_claim'
        });

        // --- AUTOMATED REAL-TIME BRANDED EMAIL DISPATCHER ---
        if (donorEmail && process.env.RESEND_API_KEY && !donorEmail.includes('void@razorpay.com')) {
            try {
                const emailHtmlTemplate = `
                    <div style="font-family: 'Poppins', Arial, sans-serif; max-width: 500px; margin: 0 auto; border: 1.5px solid #ff9933; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 15px rgba(0,0,0,0.05); background-color: #fffcf8;">
                        <div style="background: linear-gradient(135deg, #1f0802 0%, #3d1b19 100%); padding: 30px 20px; text-align: center; border-bottom: 4px solid #ff9933;">
                            <img src="https://blogger.googleusercontent.com/img/b/R29vZ2xl/AVvXsEh89ueri3DvWfVUmM76dyYJSTCLcDC6oYuAT3j-ezAKl5iDeJ97q28vt2MR39RJwL8BGI91we6F4DRj-u7j1EE2NPyQRwFs0HfYcB4HjxZ9VoeUQWGR7GdARSdow00uHqEehsr6gOVDFG15mntfIdNuOrQ_fxAZHCjMWU9kEjzaUMhuN52vsKMA6Tb9Dtx3/s256/1000096788.png" style="width: 75px; height: 75px; border-radius: 50%; border: 2.5px solid #ff9933; background: #fff;" alt="Logo" />
                            <h1 style="color: #ffcc80; margin: 12px 0 0 0; font-size: 20px; font-weight: 800; letter-spacing: 1px;">ISKCON Bhuvaikuntha</h1>
                            <p style="color: #ececec; margin: 4px 0 0 0; font-size: 11px;">Sri Sri Radha Pandharinath Mandir - Pandharpur</p>
                        </div>
                        <div style="padding: 24px; color: #333; text-align: left; line-height: 1.6;">
                            <h2 style="color: #ff8f00; font-size: 16px; font-weight: 800; margin-top: 0;">Hare Krishna, ${decodedName}! 🙏</h2>
                            <p style="font-size: 13px; margin-bottom: 15px;">Please accept our humble obeisances. All glories to Srila Prabhupada.</p>
                            <p style="font-size: 13px; margin-bottom: 20px;">Thank you for your generous contribution towards the construction and services of ISKCON Bhuvaikuntha Temple. Your donation receipt has been securely recorded on our systems:</p>
                            
                            <div style="border: 2px dashed #f28c28; background: #fffdf9; padding: 15px; border-radius: 12px; margin-bottom: 20px;">
                                <div style="display: flex; justify-content: space-between; margin: 8px 0; font-size: 12px; border-bottom: 1px solid #fdf5ea; padding-bottom: 6px;">
                                    <strong style="color: #666;">Seva Selected:</strong>
                                    <span style="color: #111; font-weight: bold; text-align: right;">${decodedSeva}</span>
                                </div>
                                <div style="display: flex; justify-content: space-between; margin: 8px 0; font-size: 12px; border-bottom: 1px solid #fdf5ea; padding-bottom: 6px;">
                                    <strong style="color: #666;">Amount Paid:</strong>
                                    <span style="color: green; font-weight: bold; text-align: right;">₹${amount}/-</span>
                                </div>
                                <div style="display: flex; justify-content: space-between; margin: 8px 0; font-size: 12px; border-bottom: 1px solid #fdf5ea; padding-bottom: 6px;">
                                    <strong style="color: #666;">Transaction ID:</strong>
                                    <span style="color: #111; font-weight: bold; font-family: monospace; text-align: right;">${targetPayment.id}</span>
                                </div>
                                ${finalUtrNumber ? `
                                <div style="display: flex; justify-content: space-between; margin: 8px 0; font-size: 12px; border-bottom: 1px solid #fdf5ea; padding-bottom: 6px;">
                                    <strong style="color: #666;">UTR Number:</strong>
                                    <span style="color: #111; font-weight: bold; font-family: monospace; text-align: right;">${finalUtrNumber}</span>
                                </div>
                                ` : ''}
                                <div style="display: flex; justify-content: space-between; margin: 8px 0; font-size: 12px;">
                                    <strong style="color: #666;">Payment Mode:</strong>
                                    <span style="color: #111; font-weight: bold; text-align: right;">${(targetPayment.method || 'UPI').toUpperCase()}</span>
                                </div>
                            </div>

                            <div style="background: #e8f5e9; border: 1.5px solid #c8e6c9; border-radius: 10px; padding: 12px; font-size: 11.5px; color: green; margin-bottom: 20px;">
                                <strong style="display: block; margin-bottom: 2px;">Bhagavad Gita Wisdom:</strong>
                                "Whatever you do, whatever you eat, whatever you offer or give away, and whatever austerities you perform — do that, O son of Kuntī, as an offering to Me." — BG 9.27
                            </div>

                            <p style="font-size: 12px; color: #777;">Note: For official 10BE (Income Tax Exemption) certificates, our accounts team will contact you securely. For any queries, please email us at bhuvaikuntha@iskcon.org or WhatsApp at +91 9226167380.</p>
                        </div>
                        <div style="background: #321614; padding: 15px; text-align: center; color: #ffcc80; font-size: 11px; font-weight: bold;">
                            🌸 Hare Krishna Hare Krishna Krishna Krishna Hare Hare 🌸<br>
                            🌸 Hare Rama Hare Rama Rama Rama Hare Hare 🌸
                        </div>
                    </div>
                `;

                await sendResendEmail(process.env.RESEND_API_KEY, donorEmail, `Hare Krishna! Seva Receipt: ${decodedSeva} 🙏`, emailHtmlTemplate);
                console.log("Real-time email dispatched successfully to: ", donorEmail);
            } catch (emailError) {
                console.error("Email dispatcher failure: ", emailError);
            }
        }

        return res.status(200).json({ 
            status: 'success', 
            message: 'Real payment verified and saved securely!',
            verified_payment_id: targetPayment.id,
            payment_details: {
                contact: donorPhone,
                method: targetPayment.method || 'UPI',
                email: donorEmail
            }
        });

    } catch (error) {
        console.error("Verification server error: ", error);
        return res.status(500).json({ error: 'सर्वर में कुछ समस्या आ गई है। कृपया थोड़ी देर बाद फिर से प्रयास करें।' });
    }
}
