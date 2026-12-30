const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db/database');
const gemini = require('../gemini');
const { hashPassword, comparePassword, generateToken } = require('../utils/auth');
const { authenticatePatient, authenticateToken } = require('../middleware/auth');

const normalizeMobile = (mob) => {
    if (!mob) return '';
    return String(mob).replace(/\D/g, '').slice(-10);
};

// In-memory rate limiter for patient login (max 5 failed attempts per 15 mins)
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;

const checkRateLimit = (key) => {
    const entry = loginAttempts.get(key);
    if (!entry) return { blocked: false };
    if (Date.now() > entry.resetAt) {
        loginAttempts.delete(key);
        return { blocked: false };
    }
    if (entry.count >= MAX_LOGIN_ATTEMPTS) {
        return { blocked: true, retryMinutes: Math.ceil((entry.resetAt - Date.now()) / 60000) };
    }
    return { blocked: false };
};

const recordFailedAttempt = (key) => {
    const entry = loginAttempts.get(key);
    if (!entry || Date.now() > entry.resetAt) {
        loginAttempts.set(key, { count: 1, resetAt: Date.now() + LOCK_WINDOW_MS });
    } else {
        entry.count += 1;
    }
};

const cookieConfig = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
};

// --- Public: Get Clinic Info for Invite Link ---
router.get('/clinic/:tenantId', async (req, res) => {
    try {
        const tenant = await db.get('SELECT id, name, status FROM tenants WHERE id = ?', [req.params.tenantId]);
        if (!tenant || tenant.status !== 'active') {
            return res.status(404).json({ error: 'Clinic invite link is invalid or inactive.' });
        }
        res.json({ id: tenant.id, name: tenant.name });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Patient Registration (Mobile Number + Password) ---
router.post('/register', async (req, res) => {
    const { mobileNumber, password, fullName, dob, email } = req.body;
    const normalized = normalizeMobile(mobileNumber);

    if (!normalized || normalized.length < 10) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    }
    if (!password || password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    if (!fullName || !fullName.trim()) {
        return res.status(400).json({ error: 'Full name is required.' });
    }

    try {
        const existing = await db.get('SELECT id FROM patient_accounts WHERE mobile_number = ?', [normalized]);
        if (existing) {
            return res.status(409).json({ error: 'An account with this mobile number already exists. Please login.' });
        }

        const accountId = crypto.randomUUID();
        const passwordHash = await hashPassword(password);

        await db.run(
            'INSERT INTO patient_accounts (id, mobile_number, password_hash, full_name, dob, email) VALUES (?, ?, ?, ?, ?, ?)',
            [accountId, normalized, passwordHash, fullName.trim(), dob || null, email || null]
        );

        // Auto-link only if both contact AND name match to prevent leaking another patient's test records
        await db.run(
            'UPDATE patients SET account_id = ? WHERE contact LIKE ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND account_id IS NULL',
            [accountId, `%${normalized}`, fullName.trim()]
        );

        const token = generateToken({
            accountId,
            mobileNumber: normalized,
            fullName: fullName.trim(),
            role: 'patient'
        });

        res.cookie('patient_token', token, cookieConfig);
        res.json({
            token,
            patient: { id: accountId, mobileNumber: normalized, fullName: fullName.trim(), dob: dob || null, email: email || null }
        });
    } catch (err) {
        console.error('[Portal Register] Error:', err.message);
        res.status(500).json({ error: 'Failed to register patient account.' });
    }
});

// --- Patient Login (Mobile Number + Password) ---
router.post('/login', async (req, res) => {
    const { mobileNumber, password } = req.body;
    const normalized = normalizeMobile(mobileNumber);

    if (!normalized || !password) {
        return res.status(400).json({ error: 'Mobile number and password are required.' });
    }

    const rateKey = `${req.ip}:${normalized}`;
    const rate = checkRateLimit(rateKey);
    if (rate.blocked) {
        return res.status(429).json({ error: `Too many failed login attempts. Try again in ${rate.retryMinutes} minute(s).` });
    }

    try {
        const account = await db.get('SELECT * FROM patient_accounts WHERE mobile_number = ?', [normalized]);
        if (!account) {
            recordFailedAttempt(rateKey);
            return res.status(401).json({ error: 'Invalid mobile number or password.' });
        }

        const valid = await comparePassword(password, account.password_hash);
        if (!valid) {
            recordFailedAttempt(rateKey);
            return res.status(401).json({ error: 'Invalid mobile number or password.' });
        }

        loginAttempts.delete(rateKey);

        const token = generateToken({
            accountId: account.id,
            mobileNumber: account.mobile_number,
            fullName: account.full_name,
            role: 'patient'
        });

        res.cookie('patient_token', token, cookieConfig);
        res.json({
            token,
            patient: {
                id: account.id,
                mobileNumber: account.mobile_number,
                fullName: account.full_name,
                dob: account.dob,
                email: account.email
            }
        });
    } catch (err) {
        console.error('[Portal Login] Error:', err.message);
        res.status(500).json({ error: 'Login failed.' });
    }
});

// --- Patient Logout ---
router.post('/logout', (req, res) => {
    res.clearCookie('patient_token');
    res.json({ success: true });
});

// --- Get Current Patient Profile ---
router.get('/me', authenticatePatient, async (req, res) => {
    try {
        const account = await db.get(
            'SELECT id, mobile_number, full_name, dob, email, created_at FROM patient_accounts WHERE id = ?',
            [req.patientAccountId]
        );
        if (!account) {
            return res.status(404).json({ error: 'Patient account not found.' });
        }
        res.json({
            id: account.id,
            mobileNumber: account.mobile_number,
            fullName: account.full_name,
            dob: account.dob,
            email: account.email
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Patient Pre-Visit AI Questions (Uses Clinic's API Key via tenantId) ---
router.post('/gemini/questions', authenticatePatient, async (req, res) => {
    const { complaint, language, tenantId } = req.body;
    if (!complaint || !tenantId) {
        return res.status(400).json({ error: 'Complaint and clinic ID are required.' });
    }
    try {
        const questions = await gemini.generateQuestions(complaint, language || 'en', tenantId);
        res.json({ questions });
    } catch (err) {
        console.error('[Portal Gemini Questions] Error:', err.message);
        res.status(500).json({ error: 'Failed to generate follow-up questions.' });
    }
});

// --- Submit Pre-Visit Intake ---
router.post('/intake', authenticatePatient, async (req, res) => {
    const { tenantId, age, gender, complaint, qaPairs } = req.body;
    if (!tenantId || !complaint) {
        return res.status(400).json({ error: 'Clinic ID and chief complaint are required.' });
    }

    try {
        const account = await db.get('SELECT * FROM patient_accounts WHERE id = ?', [req.patientAccountId]);
        if (!account) {
            return res.status(404).json({ error: 'Patient account not found.' });
        }

        const tenant = await db.get('SELECT id, name FROM tenants WHERE id = ?', [tenantId]);
        if (!tenant) {
            return res.status(404).json({ error: 'Invalid clinic.' });
        }

        // Find or create patient record for this clinic
        let patient = await db.get(
            'SELECT id FROM patients WHERE account_id = ? AND tenant_id = ?',
            [req.patientAccountId, tenantId]
        );

        let patientId;
        if (patient) {
            patientId = patient.id;
            await db.run(
                'UPDATE patients SET name = ?, age = ?, gender = ? WHERE id = ?',
                [account.full_name, Number(age) || 30, gender || 'Other', patientId]
            );
        } else {
            const insertRes = await db.run(
                'INSERT INTO patients (name, age, gender, contact, tenant_id, account_id) VALUES (?, ?, ?, ?, ?, ?)',
                [account.full_name, Number(age) || 30, gender || 'Other', account.mobile_number, tenantId, req.patientAccountId]
            );
            patientId = insertRes.lastID || insertRes.id;
        }

        // Duplicate submission guard: prevent double-submit creating 2 identical pre-visit sessions
        const recent = await db.get(
            "SELECT id FROM sessions WHERE patient_id = ? AND complaint = ? AND status = 'pre_visit_submitted' ORDER BY id DESC LIMIT 1",
            [patientId, complaint]
        );
        if (recent) {
            return res.json({
                success: true,
                sessionId: recent.id,
                clinicName: tenant.name,
                message: 'Pre-visit intake submitted successfully.'
            });
        }

        // Create pre-visit session
        const sessionRes = await db.run(
            "INSERT INTO sessions (patient_id, complaint, status, tenant_id) VALUES (?, ?, 'pre_visit_submitted', ?)",
            [patientId, complaint, tenantId]
        );
        const sessionId = sessionRes.lastID || sessionRes.id;

        // Save Q&A pairs
        const savedQas = [];
        if (Array.isArray(qaPairs)) {
            for (let i = 0; i < qaPairs.length; i++) {
                const qa = qaPairs[i];
                if (qa.question && qa.answer) {
                    await db.run(
                        'INSERT INTO qa_pairs (session_id, question, answer, order_index, tenant_id) VALUES (?, ?, ?, ?, ?)',
                        [sessionId, qa.question, qa.answer, i, tenantId]
                    );
                    savedQas.push({ question: qa.question, answer: qa.answer });
                }
            }
        }

        // Automatically generate AI clinical summary for the doctor (remains hidden from patient until approved)
        try {
            const patientObj = {
                name: account.full_name,
                age: Number(age) || 30,
                gender: gender || 'Other'
            };
            const aiSummary = await gemini.generateSummary(patientObj, complaint, savedQas, [], 'en', tenantId);
            await db.run(
                `INSERT INTO summaries (
                    session_id, chief_complaint, history_of_presenting_illness,
                    key_findings, clinical_flags, assessment_notes,
                    suggested_medications, suggested_tests, tenant_id, approved_for_patient
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    sessionId,
                    aiSummary.chief_complaint || complaint,
                    aiSummary.history_of_presenting_illness || aiSummary.history_of_complaint || '',
                    JSON.stringify(aiSummary.key_findings || []),
                    JSON.stringify(aiSummary.clinical_flags || []),
                    aiSummary.assessment_notes || '',
                    JSON.stringify(aiSummary.suggested_medications || []),
                    JSON.stringify(aiSummary.suggested_tests || []),
                    tenantId,
                    db.isPg ? false : 0
                ]
            );
        } catch (sumErr) {
            console.error('[Portal Intake] Auto-summary error:', sumErr.message);
        }

        res.json({
            success: true,
            sessionId,
            clinicName: tenant.name,
            message: 'Pre-visit intake submitted successfully.'
        });
    } catch (err) {
        console.error('[Portal Intake] Error:', err.message);
        res.status(500).json({ error: 'Failed to submit pre-visit intake.' });
    }
});

// --- Get Patient's Visits & Approved Summaries ---
const parseListField = (val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return [];
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed;
        } catch {
            // fallback to newline/comma split
        }
        return trimmed.split(/\n|,(?![^()]*\))/).map(s => s.trim()).filter(Boolean);
    }
    return [];
};

router.get('/visits', authenticatePatient, async (req, res) => {
    try {
        const visits = await db.all(
            `SELECT s.id, s.complaint, s.status, s.created_at, s.tenant_id,
                    t.name AS clinic_name,
                    sum.chief_complaint, sum.history_of_presenting_illness,
                    sum.key_findings, sum.assessment_notes,
                    sum.suggested_medications, sum.suggested_tests,
                    sum.approved_for_patient
             FROM sessions s
             JOIN patients p ON s.patient_id = p.id
             LEFT JOIN tenants t ON s.tenant_id = t.id
             LEFT JOIN summaries sum ON s.id = sum.session_id
             WHERE p.account_id = ?
             ORDER BY s.created_at DESC`,
            [req.patientAccountId]
        );

        const sanitized = await Promise.all(visits.map(async (v) => {
            const isApproved = v.approved_for_patient === true || v.approved_for_patient === 1;
            const qaPairs = await db.all(
                'SELECT question, answer FROM qa_pairs WHERE session_id = ? ORDER BY order_index ASC',
                [v.id]
            );
            return {
                id: v.id,
                complaint: v.complaint,
                status: v.status,
                created_at: v.created_at,
                clinic_name: v.clinic_name || 'Clinic',
                approved_for_patient: isApproved,
                qa_pairs: qaPairs || [],
                summary: isApproved ? {
                    chief_complaint: v.chief_complaint,
                    history_of_presenting_illness: v.history_of_presenting_illness,
                    key_findings: parseListField(v.key_findings),
                    assessment_notes: v.assessment_notes || '',
                    suggested_medications: parseListField(v.suggested_medications),
                    suggested_tests: parseListField(v.suggested_tests)
                } : null
            };
        }));

        res.json({ visits: sanitized });
    } catch (err) {
        console.error('[Portal Visits] Error:', err.message);
        res.status(500).json({ error: 'Failed to load visits.' });
    }
});

// --- Staff-Assisted Patient Password Reset ---
router.post('/reset-by-staff', authenticateToken, async (req, res) => {
    const { mobileNumber, newPassword } = req.body;
    const normalized = normalizeMobile(mobileNumber);

    if (!normalized || !newPassword || newPassword.length < 6) {
        return res.status(400).json({ error: 'Valid mobile number and new password (min 6 chars) required.' });
    }

    try {
        const account = await db.get('SELECT id FROM patient_accounts WHERE mobile_number = ?', [normalized]);
        if (!account) {
            return res.status(404).json({ error: 'Patient account not found for this mobile number.' });
        }

        const passwordHash = await hashPassword(newPassword);
        await db.run('UPDATE patient_accounts SET password_hash = ? WHERE id = ?', [passwordHash, account.id]);
        res.json({ success: true, message: 'Patient password updated.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;

