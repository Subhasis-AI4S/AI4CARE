const { verifyToken } = require('../utils/auth');

const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    let token = authHeader && authHeader.split(' ')[1];

    if (!token && req.cookies) {
        token = req.cookies.token;
    }

    if (!token) {
        return res.status(401).json({ error: 'Access denied. Please login.' });
    }

    const decoded = verifyToken(token);
    if (!decoded) {
        console.error(`[Auth] Verification failed. Token present: ${!!token}`);
        return res.status(403).json({ error: 'Invalid or expired token.' });
    }

    // Attach user and tenant info to request object
    req.user = decoded;
    req.userId = decoded.userId;
    req.tenantId = decoded.tenantId;

    // Wrap subsequent execution in the database store context for RLS
    const { dbStore } = require('../db/database');
    dbStore.run({ tenantId: decoded.tenantId, role: decoded.role || 'staff' }, () => {
        next();
    });
};

const requireSuperAdmin = (req, res, next) => {
    if (req.user && req.user.role === 'superadmin') {
        return next();
    }
    res.status(403).json({ error: 'Super Admin access required.' });
};

const authenticatePatient = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    let token = authHeader && authHeader.split(' ')[1];

    if (!token && req.cookies) {
        token = req.cookies.patient_token;
    }

    if (!token) {
        return res.status(401).json({ error: 'Patient authentication required. Please login.' });
    }

    const decoded = verifyToken(token);
    if (!decoded || decoded.role !== 'patient') {
        return res.status(403).json({ error: 'Invalid or expired patient session.' });
    }

    req.patientAccount = decoded;
    req.patientAccountId = decoded.accountId;
    next();
};

module.exports = {
    authenticateToken,
    requireSuperAdmin,
    authenticatePatient
};
