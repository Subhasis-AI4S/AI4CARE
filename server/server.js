const express = require('express');
const cors = require('cors');
const compression = require('compression');
const dotenv = require('dotenv');
const db = require('./db/database');
const path = require('path');
const fs = require('fs');
const cookieParser = require('cookie-parser');
const multer = require('multer');
// Removed csurf to use custom stateless security middleware
const { authenticateToken } = require('./middleware/auth');
const authRoutes = require('./routes/auth');
const superadminRoutes = require('./routes/superadmin');
const clinicalTemplatesRoutes = require('./routes/clinical_templates');
const patientHistoryRoutes = require('./routes/patient_history');
const patientPortalRoutes = require('./routes/patient_portal');
const { addSummaryJob } = require('./utils/queue');
const storageService = require('./utils/storage');
// Start the worker
if (process.env.NODE_ENV !== 'test') {
    require('./workers/aiWorker');
}
// Initialize environment
dotenv.config();

// Automated Database and Template Seeding Function
async function initializeDatabase() {
    console.log("--- Starting Automated Database Setup & Template Migrations ---");
    try {
        const setupDb = require('./db/setup');
        // If it's a function, call it; if it's the IIFE module (legacy), it runs on require
        if (typeof setupDb === 'function') {
            await setupDb();
        } else {
            // Legacy IIFE: just wait for it to complete
            await new Promise(resolve => setTimeout(resolve, 800));
        }

        const setupSaas = require('./db/setup_saas');
        await setupSaas();

        const migrateTemplates = require('./db/migrate_templates');
        await migrateTemplates();

        // Seed Respiratory Clinical Module (medications, investigations, Q&A questions)
        const seedRespiratory = require('./db/seed_respiratory');
        await seedRespiratory();

        // 5. Seed Default Super Admin
        try {
            const { hashPassword } = require('./utils/auth');
            const superadminEmail = 'superadmin@ai4care.com';
            const existing = await db.get('SELECT id FROM users WHERE email = ? AND role = ?', [superadminEmail, 'superadmin']);

            if (!existing) {
                const superId = 'super-admin-uuid';
                const superTenantId = 'superadmin-tenant-id';
                const hashedPassword = await hashPassword('ai4care-super-admin');

                // Create superadmin tenant
                await db.run('INSERT INTO tenants (id, name, status) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING',
                    [superTenantId, 'AI4CARE Platform Admin', 'active']);

                // Create superadmin user
                await db.run('INSERT INTO users (id, tenant_id, email, password_hash, full_name, role) VALUES (?, ?, ?, ?, ?, ?)',
                    [superId, superTenantId, superadminEmail, hashedPassword, 'AI4CARE Super Admin', 'superadmin']);

                console.log("[Seeding] Default Super Admin created: superadmin@ai4care.com");
            }
        } catch (e) {
            console.warn("[Seeding] Super Admin check skipped:", e.message);
        }

        // 6. Security: Clear leaked API keys (if any) from specific default templates
        try {
            await db.run("UPDATE settings SET value = '' WHERE key = 'gemini_api_key' AND tenant_id = 'default-clinic-id'");
            console.log("[Security] Default API keys cleared.");
        } catch (e) {
            console.warn("[Security] API key cleanup skipped:", e.message);
        }

        console.log("--- Automated Setup Complete ---");
    } catch (err) {
        console.error("Warning: Automated setup failed:", err.message);
    }
}

const app = express();
const PORT = process.env.PORT || 3001;

// Trust proxy for Render/Cloud environments to handle HTTPS cookies correctly
app.set('trust proxy', 1);

// Middleware
app.use(compression());
app.use(cors({
    origin: true, // Allow all origins for dev, or specify frontend URL
    credentials: true
}));
app.use(express.json());
app.use(cookieParser());
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

/**
 * Custom Stateless CSRF Protection Middleware
 * We use a custom header check (Standard for SPAs). 
 * This is 100% reliable as it prevents classic <form> / <img> CSRF 
 * which cannot set custom headers.
 */
const csrfProtection = (req, res, next) => {
    // 1. Safe methods are always allowed
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

    // 2. Check for custom security header (case-insensitive in req.headers)
    const token = req.headers['x-csrf-token'];

    // Log for debugging (Only in dev or if troubleshooting)
    if (!token) {
        const fullUrl = req.originalUrl || req.url;
        console.warn(`[SECURITY] Blocked ${req.method} ${fullUrl} - Missing X-CSRF-Token. Headers present: ${Object.keys(req.headers).join(', ')}`);
        return res.status(403).json({
            error: 'Security session expired. Please refresh the page.',
            code: 'EBADCSRFTOKEN'
        });
    }
    next();
};

app.get('/api/csrf-token', (req, res) => {
    // Return a session-independent but required token for compatibility
    res.json({ csrfToken: 'ai4care_secure_token_v1' });
});

// Authentication Routes
app.use('/api/auth', csrfProtection, authRoutes);

// Patient Portal Routes (uses Bearer JWT / SameSite cookie; mounted before clinic CSRF middleware)
app.use('/api/portal', patientPortalRoutes);

// Apply CSRF protection to all other API routes
app.use('/api', csrfProtection);

// Super Admin Routes
app.use('/api/superadmin', superadminRoutes);

// Respiratory Clinical Module Routes
app.use('/api/templates', clinicalTemplatesRoutes);
app.use('/api/patients/:id', patientHistoryRoutes);

// Doctor approval toggle for patient-visible summary
app.put('/api/sessions/:id/approve-patient', authenticateToken, async (req, res) => {
    const { approved } = req.body;
    try {
        await db.run(
            'UPDATE summaries SET approved_for_patient = ? WHERE session_id = ? AND tenant_id = ?',
            [approved ? 1 : 0, req.params.id, req.tenantId]
        );
        res.json({ success: true, approved: !!approved });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Patients API
app.get('/api/patients', authenticateToken, async (req, res) => {
    try {
        const rows = await db.all('SELECT * FROM patients WHERE tenant_id = ? ORDER BY created_at DESC', [req.tenantId]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/patients', authenticateToken, async (req, res) => {
    const { name, age, gender, contact } = req.body;
    
    // Server-side mobile validation (exactly 10 digits)
    const phoneDigits = (contact || '').replace(/\D/g, '');
    if (phoneDigits.length !== 10) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }
    try {
        // Idempotency check: find existing patient by contact and tenant
        const existing = await db.get('SELECT id FROM patients WHERE contact = ? AND tenant_id = ?', [contact, req.tenantId]);
        if (existing) {
            return res.json({ id: existing.id, name, age, gender, contact, tenant_id: req.tenantId, reused: true });
        }

        const result = await db.run('INSERT INTO patients (name, age, gender, contact, tenant_id) VALUES (?, ?, ?, ?, ?)', [name, age, gender, contact, req.tenantId]);
        res.json({ id: result.lastID, name, age, gender, contact, tenant_id: req.tenantId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Sessions API
app.get('/api/sessions', authenticateToken, async (req, res) => {
    const query = `
        SELECT s.*, p.name as patient_name, p.age as patient_age, sum.chief_complaint as summary_complaint
        FROM sessions s
        JOIN patients p ON s.patient_id = p.id
        LEFT JOIN summaries sum ON s.id = sum.session_id
        WHERE s.tenant_id = ?
        ORDER BY s.created_at DESC
    `;
    try {
        const rows = await db.all(query, [req.tenantId]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/sessions/:id', authenticateToken, async (req, res) => {
    const sessionId = req.params.id;
    const data = {};
    const tenantIdentifier = req.tenantId;

    try {
        // Fetch session with type-safe casting
        const session = await db.get('SELECT s.*, p.name, p.age, p.gender FROM sessions s JOIN patients p ON s.patient_id = p.id WHERE s.id::text = ? AND s.tenant_id::text = ?', [sessionId, tenantIdentifier]);
        if (!session) return res.status(404).json({ error: 'Session not found or unauthorized' });
        data.session = session;

        const [qas, docs, summary] = await Promise.all([
            db.all('SELECT * FROM qa_pairs WHERE session_id::text = ? AND tenant_id::text = ? ORDER BY order_index ASC', [sessionId, req.tenantId]),
            db.all('SELECT * FROM documents WHERE session_id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]),
            db.get('SELECT * FROM summaries WHERE session_id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId])
        ]);

        data.qa = qas;
        data.documents = docs;
        data.summary = summary;
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/sessions', authenticateToken, async (req, res) => {
    const { patient_id, complaint } = req.body;
    try {
        const result = await db.run("INSERT INTO sessions (patient_id, complaint, status, tenant_id) VALUES (?, ?, 'in_progress', ?)", [patient_id, complaint, req.tenantId]);

        if (!result.lastID) {
            console.error(`[CRITICAL] Session creation failed to return an ID. Tenant: ${req.tenantId}`);
        }

        res.json({ id: result.lastID, patient_id, complaint, status: 'in_progress', tenant_id: req.tenantId });
    } catch (err) {
        console.error('[Session Create] Failed:', err);
        res.status(500).json({ error: 'Failed to create session: ' + err.message });
    }
});

app.put('/api/sessions/:id', authenticateToken, async (req, res) => {
    const { complaint, status } = req.body;
    const id = req.params.id;

    let query = "UPDATE sessions SET ";
    const params = [];
    const sets = [];

    if (complaint !== undefined) {
        sets.push("complaint = ?");
        params.push(complaint);
    }

    if (status !== undefined) {
        sets.push("status = ?");
        params.push(status);
    }

    if (sets.length === 0) return res.status(400).json({ error: "No fields to update" });

    query += sets.join(", ") + ", updated_at = CURRENT_TIMESTAMP WHERE id::text = ? AND tenant_id::text = ?";
    params.push(id);
    params.push(req.tenantId);

    try {
        const result = await db.run(query, params);
        if (result.changes === 0) return res.status(404).json({ error: 'Session not found or unauthorized' });
        res.json({ success: true, changes: result.changes });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const logAuditEvent = async (tenantId, userId, action, details = '', ipAddress = '') => {
    try {
        await db.run(
            'INSERT INTO audit_logs (tenant_id, user_id, action, details, ip_address) VALUES (?, ?, ?, ?, ?)',
            [tenantId || 'system', userId || 'anonymous', action, details, ipAddress]
        );
    } catch (err) {
        console.warn('[Audit Log Warning]', err.message);
    }
};

app.delete('/api/sessions/:id', authenticateToken, async (req, res) => {
    const sessionId = req.params.id;

    try {
        await db.transaction(async (tx) => {
            // Check session exists and belongs to tenant with type-agnostic casting
            const session = await tx.get('SELECT id FROM sessions WHERE id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);
            if (!session) throw new Error('Session not found or unauthorized');

            // Delete associated records
            await tx.run('DELETE FROM qa_pairs WHERE session_id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);
            await tx.run('DELETE FROM documents WHERE session_id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);
            await tx.run('DELETE FROM summaries WHERE session_id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);

            // Delete the session itself
            const result = await tx.run('DELETE FROM sessions WHERE id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);
            if (result.changes === 0) throw new Error('Failed to delete session record');
        });

        // Audit log the erasure (DPDP Act Compliance)
        await logAuditEvent(req.tenantId, req.userId, 'SESSION_DATA_ERASED', `Permanently erased session ID ${sessionId}`, req.ip);

        res.json({ success: true, message: "Session and all associated data deleted successfully" });
    } catch (err) {
        console.error('Session delete failed:', err);
        res.status(err.message.includes('not found') ? 404 : 500).json({ error: err.message });
    }
});

app.put('/api/sessions/:id/status', authenticateToken, async (req, res) => {
    const { status } = req.body;
    const { id } = req.params;
    try {
        const result = await db.run('UPDATE sessions SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id::text = ? AND tenant_id::text = ?', [status, id, req.tenantId]);
        if (result.changes === 0) return res.status(404).json({ error: 'Session not found or unauthorized' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// QA Pairs API — Single Insert
app.post('/api/sessions/:id/qa', authenticateToken, async (req, res) => {
    const sessionId = req.params.id;
    const { question, answer, order_index } = req.body;

    try {
        const session = await db.get('SELECT id FROM sessions WHERE id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);
        if (!session) {
            console.error(`[CRITICAL] QA Authorization Failure: Session=${sessionId}, Tenant=${req.tenantId}. Session not found or belongs to another tenant.`);
            return res.status(404).json({ error: 'Session not found or unauthorized' });
        }

        const result = await db.run('INSERT INTO qa_pairs (session_id, question, answer, order_index, tenant_id) VALUES (?, ?, ?, ?, ?)', [sessionId, question, answer, order_index, req.tenantId]);
        res.json({ id: result.lastID, question, answer });
    } catch (err) {
        console.error('[QA] Insert failed:', err);
        res.status(500).json({ error: 'Failed to save answer record' });
    }
});

// QA Pairs API — Ultra-Fast Batch Insert (1 network roundtrip)
app.post('/api/sessions/:id/qa/batch', authenticateToken, async (req, res) => {
    const sessionId = req.params.id;
    const { items } = req.body; // Array of { question, answer, order_index }

    if (!Array.isArray(items) || items.length === 0) {
        return res.json({ success: true, inserted: 0 });
    }

    try {
        const session = await db.get('SELECT id FROM sessions WHERE id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);
        if (!session) return res.status(404).json({ error: 'Session not found or unauthorized' });

        await db.transaction(async (tx) => {
            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                await tx.run(
                    'INSERT INTO qa_pairs (session_id, question, answer, order_index, tenant_id) VALUES (?, ?, ?, ?, ?)',
                    [sessionId, item.question, item.answer, item.order_index ?? i, req.tenantId]
                );
            }
        });

        res.json({ success: true, inserted: items.length });
    } catch (err) {
        console.error('[QA Batch] Insert failed:', err);
        res.status(500).json({ error: 'Failed to batch save answers' });
    }
});

// Summary API
app.post('/api/sessions/:id/summary', authenticateToken, async (req, res) => {
    const sessionId = req.params.id;
    const {
        chief_complaint,
        history_of_presenting_illness,
        key_findings,
        clinical_flags,
        assessment_notes,
        suggested_medications,
        suggested_tests
    } = req.body;

    try {
        const row = await db.get('SELECT id FROM summaries WHERE session_id::text = ? AND tenant_id::text = ?', [sessionId, req.tenantId]);

        if (row) {
            await db.run(`UPDATE summaries SET 
                    chief_complaint = ?, history_of_presenting_illness = ?, key_findings = ?, clinical_flags = ?, assessment_notes = ?, suggested_medications = ?, suggested_tests = ?, edited_by_coordinator = 1, updated_at = CURRENT_TIMESTAMP 
                    WHERE session_id::text = ? AND tenant_id::text = ?`,
                [chief_complaint, history_of_presenting_illness, JSON.stringify(key_findings), JSON.stringify(clinical_flags), assessment_notes, JSON.stringify(suggested_medications), JSON.stringify(suggested_tests), sessionId, req.tenantId]);
            res.json({ success: true, updated: true });
        } else {
            const result = await db.run('INSERT INTO summaries (session_id, chief_complaint, history_of_presenting_illness, key_findings, clinical_flags, assessment_notes, suggested_medications, suggested_tests, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [sessionId, chief_complaint, history_of_presenting_illness, JSON.stringify(key_findings), JSON.stringify(clinical_flags), assessment_notes, JSON.stringify(suggested_medications), JSON.stringify(suggested_tests), req.tenantId]);
            res.json({ success: true, id: result.lastID });
        }
    } catch (err) {
        res.status(500).json({ error: 'Failed to save summary: ' + err.message });
    }
});

// Templates API
app.get('/api/templates', authenticateToken, async (req, res) => {
    try {
        // Return all global templates (default-clinic-id) PLUS the tenant's own custom templates
        // We use DISTINCT ON (name) to deduplicate if the tenant has a custom template that overrides a global one.
        // We order by name, then by tenant_id descending (so the tenant's UUID comes before 'default-clinic-id' alphabetically usually,
        // or we simply order by case: tenant's ID first). Actually, just manually deduplicate in JS to be safe across DBs.

        const rows = await db.all(
            "SELECT * FROM templates WHERE tenant_id = 'default-clinic-id' OR tenant_id = ? ORDER BY name ASC",
            [req.tenantId]
        );

        const uniqueTemplates = new Map();
        for (const row of rows) {
            // If the map already has this template name, only overwrite it if the current row belongs to the tenant
            if (!uniqueTemplates.has(row.name) || row.tenant_id === req.tenantId) {
                uniqueTemplates.set(row.name, row);
            }
        }

        res.json(Array.from(uniqueTemplates.values()));
    } catch (err) {
        console.error('Templates API error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/templates', authenticateToken, async (req, res) => {
    const { name, trigger_keywords, questions } = req.body;
    try {
        const result = await db.run('INSERT INTO templates (name, trigger_keywords, questions, tenant_id) VALUES (?, ?, ?, ?)', [name, trigger_keywords, JSON.stringify(questions), req.tenantId]);
        res.json({ id: result.lastID, name, trigger_keywords, tenant_id: req.tenantId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/templates/:id', authenticateToken, async (req, res) => {
    const { name, trigger_keywords, questions } = req.body;
    const templateId = req.params.id;
    const tenantId = req.tenantId;

    try {
        // 1. Try to update an existing template owned by this tenant
        const result = await db.run(
            'UPDATE templates SET name = ?, trigger_keywords = ?, questions = ? WHERE id::text = ? AND tenant_id::text = ?',
            [name, trigger_keywords, JSON.stringify(questions), templateId, tenantId]
        );

        if (result.changes > 0) {
            return res.json({ success: true, message: 'Template updated' });
        }

        // 2. If no rows updated, check if user is trying to "override" a global template
        const globalTemplate = await db.get(
            "SELECT * FROM templates WHERE id::text = ? AND tenant_id = 'default-clinic-id'",
            [templateId]
        );

        if (globalTemplate) {
            console.log(`[Templates] Tenant ${tenantId} is overriding global template: ${globalTemplate.name}`);

            // Create a new custom version for this tenant
            // If PostgreSQL, generate a new UUID; if SQLite, let it auto-increment
            if (db.isPg) {
                const newId = require('crypto').randomUUID();
                await db.run(
                    'INSERT INTO templates (id, name, trigger_keywords, questions, tenant_id) VALUES (?, ?, ?, ?, ?)',
                    [newId, name, trigger_keywords, JSON.stringify(questions), tenantId]
                );
            } else {
                await db.run(
                    'INSERT INTO templates (name, trigger_keywords, questions, tenant_id) VALUES (?, ?, ?, ?)',
                    [name, trigger_keywords, JSON.stringify(questions), tenantId]
                );
            }
            return res.json({ success: true, message: 'Custom override created' });
        }

        res.status(404).json({ error: 'Template not found or unauthorized' });
    } catch (err) {
        console.error('[Templates] PUT failed:', err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/templates/:id', authenticateToken, async (req, res) => {
    try {
        const result = await db.run('DELETE FROM templates WHERE id::text = ? AND tenant_id::text = ?', [req.params.id, req.tenantId]);
        if (result.changes === 0) return res.status(404).json({ error: 'Template not found or unauthorized' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Settings API
app.get('/api/settings', authenticateToken, async (req, res) => {
    try {
        const rows = await db.all("SELECT * FROM settings WHERE tenant_id = ? OR tenant_id = 'default-clinic-id' ORDER BY CASE WHEN tenant_id = 'default-clinic-id' THEN 1 ELSE 2 END ASC", [req.tenantId]);
        const settingsMap = {};
        rows.forEach(r => settingsMap[r.key] = r.value);
        res.json(settingsMap);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/settings', authenticateToken, async (req, res) => {
    const updates = req.body;
    try {
        await db.run('BEGIN TRANSACTION');

        for (let [key, value] of Object.entries(updates)) {
            if (key === 'gemini_api_key' && typeof value === 'string') {
                value = value.trim();
            }
            if (db.isPg) {
                await db.run('INSERT INTO settings (key, value, tenant_id) VALUES (?, ?, ?) ON CONFLICT(key, tenant_id) DO UPDATE SET value=EXCLUDED.value', [key, value, req.tenantId]);
            } else {
                await db.run('INSERT INTO settings (key, value, tenant_id) VALUES (?, ?, ?) ON CONFLICT(key, tenant_id) DO UPDATE SET value=excluded.value', [key, value, req.tenantId]);
            }
        }

        if (updates.clinic_name) {
            await db.run('UPDATE tenants SET name = ? WHERE id = ?', [updates.clinic_name, req.tenantId]);
        }
        if (updates.doctor_name) {
            await db.run('UPDATE users SET full_name = ? WHERE id = ?', [updates.doctor_name, req.userId]);
        }

        await db.run('COMMIT');
        res.json({ success: true });
    } catch (err) {
        try { await db.run('ROLLBACK'); } catch (e) { }
        res.status(500).json({ error: err.message });
    }
});



// Create uploads directory if it doesn't exist
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir);
}

// Document Upload API using Multer (Disk Storage for Local Development)
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadsDir);
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({ storage: storage });

app.post('/api/sessions/:id/documents', authenticateToken, upload.single('document'), async (req, res) => {
    const sessionId = req.params.id;
    const { note } = req.body;
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    try {
        const uploadResult = await storageService.uploadFile(req.file);

        const result = await db.run('INSERT INTO documents (session_id, filename, file_path, coordinator_note, tenant_id) VALUES (?, ?, ?, ?, ?)',
            [sessionId, req.file.originalname, uploadResult.url || uploadResult.fileName, note, req.tenantId]);

        // Cleanup local file if it was uploaded to cloud
        if (uploadResult.provider !== 'local' && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }

        res.json({ id: result.lastID, filename: req.file.originalname, tenant_id: req.tenantId, url: uploadResult.url });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Document Download API (Handle both Local File and Database Storage)
app.get('/api/documents/:id/download', authenticateToken, async (req, res) => {
    try {
        const doc = await db.get('SELECT * FROM documents WHERE id = ? AND tenant_id = ?', [req.params.id, req.tenantId]);
        if (!doc) return res.status(404).json({ error: 'Document not found' });

        // If it's a full URL (Cloudinary/Azure/GCP), redirect to it
        if (doc.file_path.startsWith('http')) {
            return res.redirect(doc.file_path);
        }

        // Local fallback
        const localPath = path.join(uploadsDir, doc.file_path);
        if (fs.existsSync(localPath)) {
            return res.sendFile(localPath);
        }

        res.status(404).json({ error: 'Document content not found' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const gemini = require('./gemini');

// Gemini Routes
app.post('/api/gemini/questions', authenticateToken, async (req, res) => {
    try {
        const { complaint, language } = req.body;
        if (!complaint) return res.status(400).json({ error: 'Complaint is required' });

        const questions = await gemini.generateQuestions(complaint, language || 'en', req.tenantId);
        res.json({ questions });
    } catch (error) {
        console.error('Error generating questions:', error);
        res.status(500).json({ error: error.message || 'Failed to generate questions' });
    }
});

app.post('/api/gemini/summary', authenticateToken, async (req, res) => {
    try {
        const { sessionId, language } = req.body;
        if (!sessionId) return res.status(400).json({ error: 'Session ID is required' });

        // 1. Mark session as processing with type-agnostic casting
        await db.run("UPDATE sessions SET status = 'processing', updated_at = CURRENT_TIMESTAMP WHERE id::text = ? AND tenant_id::text = ?", [sessionId, req.tenantId]);

        // 2. Add job to queue (returns actual summary if processed synchronously)
        const jobResult = await addSummaryJob(sessionId, req.tenantId, language || 'en');

        if (jobResult && jobResult.status === 'completed') {
            return res.json({
                success: true,
                message: 'AI summary generated successfully',
                summary: jobResult
            });
        }

        res.json({
            success: true,
            message: 'AI summary generation started in background',
            summary: { status: 'pending', session_id: sessionId }
        });
    } catch (error) {
        console.error('Error initiating summary:', error);
        res.status(500).json({ error: error.message || 'Failed to initiate summary' });
    }
});

app.post('/api/gemini/document-note', authenticateToken, async (req, res) => {
    try {
        const { filename, note, language } = req.body;
        const generatedNote = await gemini.generateDocumentNote(filename, note, language || 'en', req.tenantId);
        res.json({ note: generatedNote });
    } catch (error) {
        console.error('Error generating document note:', error);
        res.status(500).json({ error: error.message || 'Failed to generate document note' });
    }
});


// Serve static files from the React app dist folder
app.use(express.static(path.join(__dirname, '../client/dist')));

// API 404 handler (must be after all other routes)
app.use('/api', (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.originalUrl}` });
});

// The "catchall" handler: for any request that doesn't
// match one above, send back React's index.html file.
app.use((req, res, next) => {
    // If it's an API request that wasn't handled, it will be caught by the 404 handler above.
    // Otherwise, serve the React app.
    res.sendFile(path.join(__dirname, '../client/dist/index.html'));
});

// Global Error Handler (Ensures API always returns JSON instead of HTML)
app.use((err, req, res, next) => {
    console.error('Global Error Handler caught:', err);
    if (err.code === 'EBADCSRFTOKEN') {
        return res.status(403).json({ error: 'Invalid or missing CSRF token. Please refresh the page.' });
    }
    const status = err.status || 500;
    res.status(status).json({ error: err.message || 'Internal Server Error' });
});

if (process.env.NODE_ENV !== 'test') {
    initializeDatabase().then(() => {
        app.listen(PORT, () => {
            console.log(`Server is running on port ${PORT}`);
        });
    });
} else {
    app.listen(PORT, () => {
        console.log(`Server is running on port ${PORT}`);
    });
}
