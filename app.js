require('dotenv').config();

// Fix 4: Startup check - exit if SESSION_SECRET is not set
if (!process.env.SESSION_SECRET) {
    console.error('FATAL: SESSION_SECRET environment variable is not set. Refusing to start.');
    process.exit(1);
}

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const app = express();
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const cron = require('node-cron');

// Only trust proxy in production — on localhost this breaks req.ip and rate limiting
if (process.env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
}

const server = http.createServer(app);

// Initialize WebSocket server
const wss = new WebSocket.Server({ server });

// Set broadcast helper on Express app instance so that route handlers can access it
app.set('broadcastProperty', (property) => {
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify({
                type: 'NEW_PROPERTY',
                property
            }));
        }
    });
});

// ── Live presence tracking ─────────────────────────────────────────────────
// Tracks every open WS connection so admin can see online users/agents live.
const _liveClients = new Map(); // wsId → { ws, type, name, page, connectedAt, isAgent }
let _wsIdCounter = 0;

function _broadcastToAdmins(payload) {
    const msg = JSON.stringify(payload);
    for (const [, info] of _liveClients) {
        if (info.type === 'admin' && info.ws.readyState === WebSocket.OPEN) {
            info.ws.send(msg);
        }
    }
}

function _broadcastPresenceSnapshot() {
    const users   = [];
    const agents  = [];
    let   fredActive = 0;

    for (const [id, info] of _liveClients) {
        if (info.type === 'admin') continue;
        const entry = {
            id,
            name:        info.name  || 'Visitor',
            page:        info.page  || '/',
            connectedAt: info.connectedAt,
            isAgent:     !!info.isAgent,
            usingFred:   !!info.usingFred,
        };
        if (info.usingFred) fredActive++;
        if (info.isAgent) agents.push(entry); else users.push(entry);
    }

    _broadcastToAdmins({
        type:       'presence_snapshot',
        users,
        agents,
        fredActive,
        totalOnline: users.length + agents.length,
        ts:          Date.now(),
    });
}

// ── Fred WebSocket handler ─────────────────────────────────────────────────
// Each client gets a persistent WS connection. Messages from Fred stream back
// token by token through the same connection — no HTTP timeout issues.
wss.on('connection', (ws, req) => {
    const wsId = ++_wsIdCounter;

    // Parse cookies from the upgrade request to identify the user
    // We can't access express-session here but we can read identity messages
    _liveClients.set(wsId, {
        ws,
        type:        'visitor',
        name:        null,
        page:        null,
        isAgent:     false,
        usingFred:   false,
        connectedAt: new Date().toISOString(),
    });

    ws.on('close', () => {
        _liveClients.delete(wsId);
        _broadcastPresenceSnapshot();
    });

    ws.on('message', async (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch (_) { return; }

        // ── Presence identification ──────────────────────────────────────
        if (msg.type === 'identify') {
            const info = _liveClients.get(wsId);
            if (info) {
                info.type    = msg.isAdmin ? 'admin' : (msg.isAgent ? 'agent' : 'user');
                info.name    = msg.name    || null;
                info.page    = msg.page    || '/';
                info.isAgent = !!msg.isAgent;
                _liveClients.set(wsId, info);
                _broadcastPresenceSnapshot();

                // Send the admin a full snapshot immediately on join
                if (msg.isAdmin) {
                    ws.send(JSON.stringify({ type: 'identify_ack' }));
                }
            }
            return;
        }

        // ── Page navigation update ───────────────────────────────────────
        if (msg.type === 'page_change') {
            const info = _liveClients.get(wsId);
            if (info) {
                info.page = msg.page || info.page;
                _liveClients.set(wsId, info);
                _broadcastPresenceSnapshot();
            }
            return;
        }

        // ── Fred chat messages ───────────────────────────────────────────
        if (msg.type !== 'fred_chat') return;

        // Mark this connection as actively using Fred
        const info = _liveClients.get(wsId);
        if (info) {
            info.usingFred = true;
            _liveClients.set(wsId, info);
        }

        _broadcastToAdmins({
            type:    'fred_activity',
            wsId,
            name:    info?.name    || 'Visitor',
            isAgent: !!info?.isAgent,
            preview: (msg.user_message || '').slice(0, 80),
            ts:      Date.now(),
        });

        const { user_message, session_id, is_agent, chat_history = [] } = msg;
        if (!user_message || typeof user_message !== 'string' || !user_message.trim()) return;

        const fredUrl = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');

        try {
            const controller = new AbortController();
            // No timeout — WebSocket stays open as long as needed
            const fredBody = {
                user_message: user_message.trim(),
                chat_history,
                is_agent: !!is_agent,
            };
            if (session_id) fredBody.session_id = session_id;

            const fredRes = await fetch(`${fredUrl}/generate`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify(fredBody),
                signal:  controller.signal,
            });

            if (!fredRes.ok) {
                ws.send(JSON.stringify({ type: 'fred_error', message: 'Fred AI engine returned an error.' }));
                return;
            }

            // Stream Fred's SSE tokens over WebSocket
            const reader  = fredRes.body.getReader();
            const decoder = new TextDecoder();
            let buffer    = '';
            let fullReply = '';

            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    // Store for pending poll (refresh fallback)
                    if (session_id && fullReply) {
                        _pendingReplies.set(session_id, { reply: fullReply, ts: Date.now() });
                    }
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: 'fred_done' }));
                    }
                    // Mark Fred session as finished, update presence snapshot
                    const doneInfo = _liveClients.get(wsId);
                    if (doneInfo) { doneInfo.usingFred = false; _liveClients.set(wsId, doneInfo); }
                    _broadcastPresenceSnapshot();
                    break;
                }
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop();
                for (const line of lines) {
                    const t = line.trim();
                    if (!t.startsWith('data:')) continue;
                    try {
                        const chunk = JSON.parse(t.slice(5).trim());
                        if (chunk.token)  fullReply += chunk.token;
                        if (chunk.reply)  fullReply  = chunk.reply;
                        // Forward every SSE chunk as a WebSocket message
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.send(JSON.stringify({ type: 'fred_chunk', ...chunk }));
                        }
                    } catch (_) {}
                }
            }
        } catch (err) {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'fred_error', message: 'Could not reach Fred. Please try again later.' }));
            }
        }
    });
});


app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'", 
          "https://cdn.jsdelivr.net", 
          "https://accounts.google.com", 
          "https://unpkg.com", 
          "https://cdn.emailjs.com",
          "https://cdn.smileidentity.com",
          "'unsafe-inline'" 
        ],
        scriptSrcAttr: ["'self'", "'unsafe-inline'"], 
        frameSrc: [
            "'self'", 
            "https://www.google.com", 
            "https://accounts.google.com",
            "https://cdn.smileidentity.com",
            "https://googleusercontent.com",
            "https://maps.google.com",
            "https://googleusercontent.com"
        ],
        connectSrc: [
          "'self'", 
          "https://easyfind.com.ng", 
          "https://api.paystack.co", 
          "https://nominatim.openstreetmap.org",
          "https://api.emailjs.com",
          "https://cdn.smileidentity.com",
          "https://unpkg.com",
          "https://accounts.google.com",
          "https://oauth2.googleapis.com",
          "https://www.googleapis.com",
          "https://*.tile.openstreetmap.org"
        ], 
        imgSrc: [
          "'self'", 
          "data:", 
          "https:", 
          "https://*.tile.openstreetmap.org"
        ],
        styleSrc: ["'self'", "'unsafe-inline'", "https:"],
      },
    },
  })
);

// Add these explicit headers or update your existing Helmet configuration
app.use((req, res, next) => {
    // Allows Google to communicate with your localhost environment smoothly
    res.setHeader("Referrer-Policy", "no-referrer-when-downgrade");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    next();
});

// Compress all responses — reduces payload size by 60-80%
app.use(compression());

const allowedOrigins = process.env.NODE_ENV === 'production'
    ? (process.env.APP_URL ? process.env.APP_URL.split(',') : [])
    : true;

app.use(cors({
    origin: allowedOrigins,
    credentials: true
}));

// Add this near your other app.use statements
app.use((req, res, next) => {
  if (req.url.endsWith('.webp')) {
    res.setHeader('Content-Type', 'image/webp');
  } else if (req.url.endsWith('.jpg') || req.url.endsWith('.jpeg')) {
    res.setHeader('Content-Type', 'image/jpeg');
  }
  next();
});
// Database
const connectDB = require('./db.js');
const startLocalScraper = require('./routes/localScraper.js');

connectDB()
  .then(() => {
    console.log('Database connected.');

    // Run scraper on both dev and production — now headless so no display needed
    console.log('[Scraper] Scheduling local scraper...');

    // Run once 30 seconds after startup (gives the server time to fully boot)
    setTimeout(() => {
      console.log('[Scraper] Running initial scrape...');
      startLocalScraper().catch(err =>
        console.error('[Scraper] Initial run error:', err.message)
      );
    }, 30 * 1000);

    // Re-run every 6 hours
    cron.schedule('0 */6 * * *', () => {
      console.log('[Scraper] Cron triggered — starting scheduled scrape...');
      startLocalScraper().catch(err =>
        console.error('[Scraper] Cron run error:', err.message)
      );
    });
  })
  .catch(err => {
    console.error('Failed to connect to DB:', err);
    process.exit(1);
  });
// API END POINT
const signup = require('./routes/signup.js');
const messageAPI = require('./routes/message.js');
const agent = require('./routes/agent.js');
const agentProfileUpload = require('./routes/agent-profile-upload.js');
const AGENT_POST = require('./routes/agent-upload.js');
const VIEW_POST = require('./routes/view-post.js');
const PAYMENT_FOR_BOOST = require('./routes/payment-for-boost.js');
const FEEDBACK = require('./routes/feedback.js');
const SEARCH_ENGINE     = require('./routes/agent-search-engine.js');
const PROPERTY_SEARCH   = require('./routes/property-search.js');
const PROPERTY_REPORT = require('./routes/property-report.js');
const NIN_VERIFICATION = require('./routes/agent-verification.js');
const PROJECTS = require('./routes/projects.js');
const TRANSACTIONS = require('./routes/transactions.js');
const COMMENT = require('./routes/comment.js');
const WHATSAPP = require('./routes/whatsapp.js');
const PARTNERSHIP = require('./routes/partnership.js');
// Database schema
const PageViews = require('./model/PageViews.js');
const VisitorLog = require('./model/VisitorLog.js');

// Add or update this in app.js
app.use(express.json({
    verify: (req, res, buf) => {
        // Capture raw bytes if the route is for verification OR boost webhooks
        if (req.originalUrl.startsWith('/api/verification/webhook') || 
            req.originalUrl.startsWith('/api/payment-boost/webhook')) { // Adjust this path to match your exact boost webhook path
            req.rawBody = buf;
        }
    }
}));


// Geocode location via Nominatim — server-side to avoid mobile CORS issues
app.get('/api/geocode', async (req, res) => {
    const { location } = req.query;
    if (!location) return res.json({ success: false });

    try {
        // Use the location exactly as sent — the client already appends ", Nigeria"
        // Do NOT append a city/state here; it corrupts searches outside Enugu
        const query      = encodeURIComponent(location);
        const url        = `https://nominatim.openstreetmap.org/search?q=${query}&format=json&limit=1&countrycodes=ng`;
        const controller = new AbortController();
        const timeout    = setTimeout(() => controller.abort(), 5000);

        const response = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent':      'EasyFind/1.0',
                'Accept-Language': 'en'
            }
        });
        clearTimeout(timeout);

        const data = await response.json();
        if (data && data.length > 0) {
            res.json({ success: true, lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) });
        } else {
            res.json({ success: false });
        }
    } catch (err) {
        res.json({ success: false });
    }
});

app.use(express.json());

app.use(express.urlencoded({
    extended: true
}));

app.use(cookieParser());

app.use(session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: process.env.NODE_ENV === 'production' ? 'strict' : 'lax',
        maxAge: 1000 * 60 * 60 * 24 * 30// a month
    }
}));

function requireAdmin(req, res, next) {
    if (!req.session.admin) {
        // If the request expects JSON or is an API request, return JSON response
        if (req.originalUrl.startsWith('/api/') || 
            req.xhr || 
            (req.headers.accept && req.headers.accept.includes('application/json'))) {
            return res.status(403).json({
                success: false,
                message: 'Admin authentication required'
            });
        }
        // Otherwise, for browser navigation requests to admin pages, redirect to the login page
        return res.redirect('/admin/login');
    }
    next();
}

// Get page views — uses $inc for atomic concurrent-safe updates
app.get('/api/views', async (req, res) => {
    try {
        // Use 'x-forwarded-for' if behind a proxy like Nginx or Cloudflare
        const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip || req.socket?.remoteAddress;
        const today = new Date().toISOString().slice(0, 10);

        // 1. Try to record unique IP. 
        // The 'unique' index in VisitorLog prevents duplicate entries per day.
        const isNewVisitor = await VisitorLog.updateOne(
            { date: today, ip: ip },
            { $setOnInsert: { date: today, ip: ip } },
            { upsert: true }
        );

        // 2. Increment stats in PageViews
        const record = await PageViews.findOneAndUpdate(
            { date: today },
            { 
                $inc: { 
                    count: 1, 
                    uniqueVisitors: isNewVisitor.upsertedCount > 0 ? 1 : 0 
                } 
            },
            { upsert: true, new: true }
        );

        res.json({
            success: true,
            views: record.count,
            uniqueVisitors: record.uniqueVisitors
        });
    } catch (err) {
        console.error('Error tracking views:', err);
        res.status(500).json({ success: false, message: 'Error tracking views' });
    }
});

// Get views statistics for analytics dashboard
app.get('/api/views/stats', requireAdmin, async (req, res) => {
    try {
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - 14);
        const cutoffStr = cutoff.toISOString().slice(0, 10);

        const records = await PageViews.find({ date: { $gte: cutoffStr } }).lean();
        const byDate = {};
        records.forEach(r => { byDate[r.date] = r; });

        // Build data using the pre-calculated 'uniqueVisitors' field
        const days = [];
        for (let i = 6; i >= 0; i--) {
            const d = new Date();
            d.setDate(d.getDate() - i);
            const key = d.toISOString().slice(0, 10);
            days.push({ 
                label: d.toLocaleDateString('en-GB', { weekday: 'short' }), 
                count: byDate[key]?.count || 0 
            });
        }

        const totalViews = records.reduce((s, r) => s + r.count, 0);
        const totalUnique = records.reduce((s, r) => s + r.uniqueVisitors, 0);

        res.json({
            success: true,
            totalViews,
            uniqueVisitors: totalUnique,
            daily: days
        });
    } catch (err) {
        console.error('Error getting view stats:', err);
        res.status(500).json({ success: false, message: 'Error' });
    }
});

// Serve term and service to the user as first visit
app.get('/api/first-visit', async (req, res) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip || req.socket.remoteAddress;
    try {
        // Look for ANY entry with this IP in the logs
        const exists = await VisitorLog.findOne({ ip: ip });
        res.json({ firstVisit: !exists });
    } catch (error) {
        console.error('First visitor error:', error)
        res.status(500).json({ message: 'Error' });
    }
});


// Ensure required folders exist on startup
const uploadPropertyDir = path.join(__dirname, 'agent-loged', 'upload-property');
if (!fs.existsSync(uploadPropertyDir)) fs.mkdirSync(uploadPropertyDir, { recursive: true });


//Direct URL — static assets with cache headers
// No cache in development so changes are visible immediately
// Cache in production for performance
const staticOpts = process.env.NODE_ENV === 'production' ? { maxAge: '1h' }  : {};
const assetOpts  = process.env.NODE_ENV === 'production' ? { maxAge: '2d' }  : {};

// Cache busting — every server restart gets a new version token
// HTML files can reference ?v=BUILD_VERSION to force browser refresh
app.locals.v = process.env.NODE_ENV === 'production'
    ? (process.env.APP_VERSION || '1')
    : Date.now().toString();

// In development: send no-cache headers for JS/CSS so browser always fetches fresh
if (process.env.NODE_ENV !== 'production') {
    app.use((req, res, next) => {
        if (req.path.endsWith('.js') || req.path.endsWith('.css')) {
            res.setHeader('Cache-Control', 'no-store');
        }
        next();
    });
}

// Function to force no-cache for HTML files
const noCacheHtml = (res, path) => {
    if (path.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    }
};


app.use(express.static('public', { ...staticOpts, setHeaders: noCacheHtml }));
app.use('/face-models', express.static('face-models', assetOpts));
app.use('/admin', express.static('admin', { ...staticOpts, setHeaders: noCacheHtml }));
app.use('/agent-loged', express.static('agent-loged', staticOpts));
app.get('/agent-loged/partner', (req, res) => {
    if (!req.session?.agent) return res.redirect('/login-agent');
    res.sendFile(path.join(__dirname, 'agent-loged', 'partner.html'));
});
app.use('/agent-profiles', express.static('agent-profiles', assetOpts));
app.use('/user-profiles',  express.static('user-profiles',  assetOpts));
app.use('/property', express.static('public/property', staticOpts));
app.use('/login-agent', express.static('public/login-agent.html', staticOpts));
app.use('/signup-agent', express.static('public/signup-agent.html', staticOpts));
app.use('/agent-profile', express.static('public/agent-profile', staticOpts));
app.use('/agent-loged/upload-profilepicture', express.static('agent-loged/upload-image.html', staticOpts));
app.use('/agent-loged/setting', express.static('agent-loged/setting.html', staticOpts));
app.use('/appeal', express.static('appeal', staticOpts));
app.use('/boost-account', express.static('boost-account', staticOpts));
app.use('/password-reset', express.static('password-reset', staticOpts));
app.use('/verification-payment', express.static('verification-payment', staticOpts));
// Terms 
app.use('/terms', express.static('public/terms.html'));
app.use('/private-policy', express.static('public/private-policy.html'));

// ── Agent Verification page — gate by payment ─────────
// Session-independent: reads agentId from Paystack metadata so it works
// even if the session expired while the agent was on Paystack's payment page.
app.get('/agent-verification', async (req, res, next) => {
    const { reference, trxref } = req.query;
    const paymentRef = reference || trxref;

    const AgentUser = require('./model/AgentUser.js');
    const axios = require('axios');

    // Case 1: Paystack redirected back with a reference
    if (paymentRef) {
        try {
            const paystackRes = await axios.get(
                `https://api.paystack.co/transaction/verify/${encodeURIComponent(paymentRef)}`,
                { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` } }
            );
            const txData = paystackRes.data?.data;

            if (txData && txData.status === 'success') {
                // Read agentId from metadata — works even without a session
                const agentId = txData.metadata?.agentId
                    || req.session?.agent?.id
                    || req.session?.agent?._id;

                if (!agentId) {
                    console.error('[Verification] No agentId found in metadata or session');
                    return res.redirect('/verification-payment');
                }

                // Activate subscription based on plan in metadata
                const plan = txData.metadata?.plan;
                const VERIFY_PLANS = { weekly: 7, monthly: 30, yearly: 365 };
                const planDays = VERIFY_PLANS[plan];

                const updateFields = { verifyPayment: true };
                if (planDays) {
                    const expiry = new Date();
                    expiry.setDate(expiry.getDate() + planDays);
                    updateFields.verifySubscriptionPlan   = plan;
                    updateFields.verifySubscriptionStatus = 'active';
                    updateFields.verifySubscriptionExpiry = expiry;
                }

                // Update DB
                await AgentUser.findByIdAndUpdate(agentId, updateFields);

                // Sync session if still alive
                if (req.session?.agent) {
                    req.session.agent.verifyPayment = true;
                    req.session.save(() => {});
                }

                console.log(`[Verification] Payment confirmed for agent ${agentId} (plan: ${plan || 'legacy'})`);
                // Redirect to clean URL
                return res.redirect('/agent-verification');
            }
        } catch (err) {
            console.error('Paystack verify error:', err.message);
        }
        return res.redirect('/verification-payment');
    }

    // Case 2: Direct visit — must be logged in
    if (!req.session?.agent) {
        return res.redirect('/login-agent');
    }

    const agentId = req.session.agent.id || req.session.agent._id;

    try {
        const agent = await AgentUser.findById(agentId)
            .select('verifyPayment verifyFreeForever verifySubscriptionStatus verifySubscriptionExpiry stand')
            .lean();

        if (agent) {
            const now     = new Date();
            const hasAccess =
                agent.verifyFreeForever ||
                agent.stand === 'Verified Agent' ||
                agent.verifyPayment ||
                (agent.verifySubscriptionStatus === 'active' &&
                 agent.verifySubscriptionExpiry &&
                 agent.verifySubscriptionExpiry > now);

            if (hasAccess) {
                return res.sendFile(path.join(__dirname, 'agent-verification', 'index.html'));
            }
        }
        return res.redirect('/verification-payment');
    } catch (err) {
        console.error('Agent verification check error:', err.message);
        return res.redirect('/verification-payment');
    }
});

// ── Clean admin routes (no .html) ─────────────────────
const adminPages = ['dashboard', 'agents', 'analytics', 'inbox', 'projects', 'settings', 'feedback', 'transactions', 'reports', 'fred-monitor', 'logs'];
adminPages.forEach(page => {
    const file = page === 'dashboard' ? 'index' : page;
    if (page === 'login') {
        // Login page is public
        app.get(`/admin/${page}`, (req, res) => {
            res.sendFile(path.join(__dirname, 'admin', `${file}.html`));
        });
    } else {
        // Fix 15: All other admin pages require admin auth
        app.get(`/admin/${page}`, requireAdmin, (req, res) => {
            res.sendFile(path.join(__dirname, 'admin', `${file}.html`));
        });
    }
});

// ── Clean password-reset routes (no .html) ────────────
app.get('/password-reset/forgot-password', (req, res) => res.sendFile(path.join(__dirname, 'password-reset', 'forgot-password.html')));
app.get('/password-reset/verify-reset',    (req, res) => res.sendFile(path.join(__dirname, 'password-reset', 'verify-reset.html')));
app.get('/password-reset/verify-otp',      (req, res) => res.sendFile(path.join(__dirname, 'password-reset', 'verify-otp.html')));
app.get('/password-reset/reset-password',  (req, res) => res.sendFile(path.join(__dirname, 'password-reset', 'reset-password.html')));
app.get('/contact',    (req, res) => res.sendFile(path.join(__dirname, 'public', 'contact.html')));
app.get('/our-agent',  (req, res) => res.sendFile(path.join(__dirname, 'public', 'our-agent.html')));
app.get('/properties', (req, res) => res.sendFile(path.join(__dirname, 'public', 'properties.html')));
app.get('/private-policy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'private-policy.html')));
app.get('/upgrade-to-agent', (req, res) => res.sendFile(path.join(__dirname, 'public', 'upgrade-to-agent.html')));

app.get('/fred-ai', (req, res) => {
    const html = require('fs').readFileSync(path.join(__dirname, 'public', 'AI.html'), 'utf8')
        .replace('YOUR_GOOGLE_CLIENT_ID', process.env.GOOGLE_CLIENT_ID || '');
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Cache-Control', 'no-store');
    res.send(html);
});
app.get('/user-profile', (req, res) => res.sendFile(path.join(__dirname, 'public', 'user-profile', 'index.html')));

signup(app);
messageAPI(app);
agent(app);
agentProfileUpload(app);
AGENT_POST(app);
VIEW_POST(app);
SEARCH_ENGINE(app);
PROPERTY_SEARCH(app);
PAYMENT_FOR_BOOST(app);
FEEDBACK(app);
PROPERTY_REPORT(app);
NIN_VERIFICATION(app);
PROJECTS(app);
TRANSACTIONS(app);

// ── Admin: Send push notification to agents ───────────────
const { sendPushToAgents, sendPushToAllAgents } = require('./utils/push.js');

app.post('/api/admin/push', async (req, res) => {
    if (!req.session.admin) return res.status(403).json({ success: false, message: 'Admin only' });

    const { title, message, url, agentIds, sendToAll } = req.body;
    if (!title || !message) return res.status(400).json({ success: false, message: 'Title and message are required' });

    try {
        if (sendToAll) {
            await sendPushToAllAgents({ title, message, url });
            res.json({ success: true, message: 'Push sent to all subscribers' });
        } else if (agentIds && agentIds.length) {
            await sendPushToAgents({ agentIds, title, message, url });
            res.json({ success: true, message: `Push sent to ${agentIds.length} agent(s)` });
        } else {
            res.status(400).json({ success: false, message: 'Provide agentIds or set sendToAll: true' });
        }
    } catch (err) {
        console.error('Admin push error:', err.message);
        res.status(500).json({ success: false, message: 'Failed to send push' });
    }
});
COMMENT(app);
WHATSAPP(app);
PARTNERSHIP(app);

// ── Fred usage tracker (MongoDB-backed) ──────────────────────────────────
// Persists across restarts. One document per unique user in FredUsage collection.
const FredUsage = require('./model/FredUsage.js');

function trackFredWebUsage(req) {
    const userId = req.session?.userId;
    const key    = userId ? String(userId) : `anon:${req.ip}`;
    // fire-and-forget — never block the chat response
    setImmediate(async () => {
        try {
            await FredUsage.findOneAndUpdate(
                { channel: 'web', key },
                {
                    $inc: { messages: 1 },
                    $set: { lastSeen: new Date(), name: req.session?.name || null },
                    $setOnInsert: {
                        userId:    userId || null,
                        isAnon:    !userId,
                        firstSeen: new Date(),
                    },
                },
                { upsert: true, new: true }
            );
        } catch (e) { console.error('[FredUsage] web track error:', e.message); }
    });
}

// Called by whatsapp.js to register a message — fire-and-forget
async function trackFredWhatsAppUsage(jid) {
    try {
        await FredUsage.findOneAndUpdate(
            { channel: 'whatsapp', key: jid },
            {
                $inc: { messages: 1 },
                $set: { lastSeen: new Date(), jid },
                $setOnInsert: { isAnon: false, firstSeen: new Date() },
            },
            { upsert: true, new: true }
        );
    } catch (e) { console.error('[FredUsage] whatsapp track error:', e.message); }
}
global._trackFredWhatsApp = trackFredWhatsAppUsage;

// ── Fred AI proxy ─────────────────────────────────────────────────────────
// Forwards chat requests from the browser to the local FastAPI Fred engine.
// Fred runs as a separate Python process on FRED_URL (default 127.0.0.1:8000).
// Fred streams SSE tokens — this proxy pipes them straight through to the browser.

// Health check — used by Fred Monitor page
app.get('/api/fred/health', requireAdmin, async (req, res) => {
    const fredUrl = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const fredRes = await fetch(`${fredUrl}/health`, { signal: controller.signal });
        clearTimeout(timeout);
        if (fredRes.ok) {
            const data = await fredRes.json().catch(() => ({}));
            return res.json({ online: true, status: 'ok', ...data });
        }
        return res.json({ online: false, status: 'error', message: `Fred returned ${fredRes.status}` });
    } catch (err) {
        return res.json({ online: false, status: 'offline', message: err.message });
    }
});

app.post('/api/fred/chat', async (req, res) => {
    const { user_message, chat_history = [], session_id } = req.body;
    if (!user_message || typeof user_message !== 'string' || !user_message.trim()) {
        return res.status(400).json({ success: false, message: 'user_message is required.' });
    }

    // Track usage (non-blocking)
    trackFredWebUsage(req);

    const fredUrl = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 120000); // 120 s — streaming takes longer

        const fredBody = {
            user_message: user_message.trim(),
            chat_history,
            is_agent: !!(req.session?.agent),   // tell Fred if caller is an agent
        };
        if (session_id && typeof session_id === 'string') fredBody.session_id = session_id;

        const fredRes = await fetch(`${fredUrl}/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fredBody),
            signal: controller.signal
        });

        clearTimeout(timeout);

        if (!fredRes.ok) {
            const errText = await fredRes.text();
            console.error('[Fred proxy] FastAPI error:', fredRes.status, errText);
            return res.status(502).json({ success: false, message: 'Fred AI engine returned an error.' });
        }

        // ── Pipe the SSE stream straight through to the browser ────────────
        res.setHeader('Content-Type',  'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.flushHeaders();

        // Node.js fetch returns a Web Streams ReadableStream — pipe it
        const reader = fredRes.body.getReader();
        const decoder = new TextDecoder();
        let fullReply = '';
        let buffer = '';

        const pump = async () => {
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        // Store full reply for polling after disconnect/refresh
                        if (session_id && fullReply) {
                            _pendingReplies.set(session_id, { reply: fullReply, ts: Date.now() });
                        }
                        res.end();
                        return;
                    }
                    const chunk = decoder.decode(value, { stream: true });
                    // Collect tokens from SSE for pending store
                    buffer += chunk;
                    const lines = buffer.split('\n');
                    buffer = lines.pop();
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (!trimmed.startsWith('data:')) continue;
                        try {
                            const parsed = JSON.parse(trimmed.slice(5).trim());
                            if (parsed.token) fullReply += parsed.token;
                            if (parsed.reply) fullReply = parsed.reply;
                        } catch (_) {}
                    }
                    // Write and immediately flush so browser sees each chunk
                    const flushed = res.write(chunk);
                    if (!flushed) await new Promise(resolve => res.once('drain', resolve));
                }
            } catch (pumpErr) {
                // Client disconnected — keep processing and store reply
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        const chunk = decoder.decode(value, { stream: true });
                        buffer += chunk;
                        const lines = buffer.split('\n');
                        buffer = lines.pop();
                        for (const line of lines) {
                            const trimmed = line.trim();
                            if (!trimmed.startsWith('data:')) continue;
                            try {
                                const parsed = JSON.parse(trimmed.slice(5).trim());
                                if (parsed.token) fullReply += parsed.token;
                                if (parsed.reply) fullReply = parsed.reply;
                            } catch (_) {}
                        }
                    }
                } catch (_) {}
                if (session_id && fullReply) {
                    _pendingReplies.set(session_id, { reply: fullReply, ts: Date.now() });
                }
                res.end();
            }
        };

        req.on('close', () => { /* pump handles disconnect */ });
        pump();

    } catch (err) {
        if (err.name === 'AbortError') {
            console.error('[Fred proxy] Request timed out');
            return res.status(504).json({ success: false, message: '⚠️ Fred AI engine timed out. Please try again.' });
        }
        console.error('[Fred proxy] Error:', err.message);
        return res.status(503).json({ success: false, message: '⚠️ Fred AI engine is offline. Please start it first.' });
    }
});

app.post('/api/fred/session/clear', async (req, res) => {
    const { session_id } = req.body;
    if (!session_id || typeof session_id !== 'string') {
        return res.status(400).json({ success: false, message: 'session_id is required.' });
    }
    const fredUrl = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
    try {
        const fredRes = await fetch(`${fredUrl}/session/clear`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ session_id }),
        });
        const data = await fredRes.json().catch(() => ({}));
        return res.json(data);
    } catch (err) {
        // Non-fatal — client doesn't need to block on this
        return res.json({ success: true, note: 'Fred offline — session will expire automatically.' });
    }
});

// ── Live presence snapshot (REST fallback for admin) ──────────────────────
app.get('/api/admin/live-presence', requireAdmin, (req, res) => {
    const users  = [];
    const agents = [];
    let fredActive = 0;

    for (const [id, info] of _liveClients) {
        if (info.type === 'admin') continue;
        const entry = {
            id,
            name:        info.name  || 'Visitor',
            page:        info.page  || '/',
            connectedAt: info.connectedAt,
            isAgent:     !!info.isAgent,
            usingFred:   !!info.usingFred,
        };
        if (info.usingFred) fredActive++;
        if (info.isAgent) agents.push(entry); else users.push(entry);
    }

    res.json({
        success:     true,
        users,
        agents,
        fredActive,
        totalOnline: users.length + agents.length,
    });
});

// ── Fred usage stats (for admin monitor) ──────────────────────────────────
app.get('/api/fred/usage-stats', requireAdmin, async (req, res) => {
    try {
        const [webUsers, waUsers] = await Promise.all([
            FredUsage.find({ channel: 'web' }).sort({ lastSeen: -1 }).lean(),
            FredUsage.find({ channel: 'whatsapp' }).sort({ lastSeen: -1 }).lean(),
        ]);

        const signedIn     = webUsers.filter(u => !u.isAnon);
        const anonymous    = webUsers.filter(u =>  u.isAnon);
        const totalWebMsgs = webUsers.reduce((s, u) => s + u.messages, 0);
        const totalWaMsgs  = waUsers.reduce((s,  u) => s + u.messages, 0);

        res.json({
            web: {
                uniqueUsers:   webUsers.length,
                signedIn:      signedIn.length,
                anonymous:     anonymous.length,
                totalMessages: totalWebMsgs,
                recentUsers:   webUsers.slice(0, 20).map(u => ({
                    name:      u.name || (u.isAnon ? 'Anonymous' : 'User'),
                    isAnon:    u.isAnon,
                    messages:  u.messages,
                    lastSeen:  u.lastSeen,
                    firstSeen: u.firstSeen,
                })),
            },
            whatsapp: {
                uniqueUsers:   waUsers.length,
                totalMessages: totalWaMsgs,
                recentUsers:   waUsers.slice(0, 20).map(u => ({
                    jid:       u.jid || u.key,
                    messages:  u.messages,
                    lastSeen:  u.lastSeen,
                    firstSeen: u.firstSeen,
                })),
            },
            totals: {
                uniqueUsers:   webUsers.length + waUsers.length,
                totalMessages: totalWebMsgs + totalWaMsgs,
            },
        });
    } catch (err) {
        console.error('[FredUsage] stats error:', err.message);
        res.status(500).json({ success: false, message: 'Could not load usage stats.' });
    }
});

app.get('/api/fred/session/stats', requireAdmin, async (req, res) => {
    const fredUrl = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
    try {
        const fredRes = await fetch(`${fredUrl}/session/stats`);
        const data    = await fredRes.json().catch(() => ({}));
        return res.json(data);
    } catch (err) {
        return res.status(503).json({ success: false, message: 'Fred offline.' });
    }
});

// ── Fred LLM backend status ────────────────────────────────────────────────
app.get('/api/fred/llm/status', requireAdmin, async (req, res) => {
    const fredUrl = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
    try {
        const fredRes = await fetch(`${fredUrl}/llm/status`);
        const data    = await fredRes.json().catch(() => ({}));
        return res.json(data);
    } catch (err) {
        return res.status(503).json({ success: false, message: 'Fred offline.' });
    }
});

// ── Admin Logs — in-memory ring buffer ────────────────────────────────────
// Captures stdout/stderr from both Node (EasyFind) and Fred (Python via proxy).
// Max 2000 lines kept in RAM; older lines are dropped automatically.

const LOG_BUFFER_SIZE = 2000;
const _logBuffer = [];   // { ts, src, level, msg, cursor }
let   _logCursor = 0;

function _classifyLevel(msg) {
    const m = msg.toLowerCase();
    if (m.includes('error') || m.includes('exception') || m.includes('traceback') ||
        m.includes('failed') || m.includes('fatal'))   return 'error';
    if (m.includes('warn') || m.includes('warning'))   return 'warn';
    if (m.includes('debug') || m.includes('verbose'))  return 'debug';
    return 'info';
}

function pushLog(src, msg) {
    if (!msg || !msg.trim()) return;
    const entry = {
        ts:     new Date().toLocaleTimeString('en-GB', { hour12: false }),
        src,
        level:  _classifyLevel(msg),
        msg:    msg.trim(),
        cursor: ++_logCursor,
    };
    _logBuffer.push(entry);
    if (_logBuffer.length > LOG_BUFFER_SIZE) _logBuffer.shift();
}

// Intercept Node.js process stdout/stderr to capture EasyFind logs
const _origStdoutWrite  = process.stdout.write.bind(process.stdout);
const _origStderrWrite  = process.stderr.write.bind(process.stderr);

process.stdout.write = (chunk, ...args) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    text.split('\n').forEach(line => { if (line.trim()) pushLog('easyfind', line); });
    return _origStdoutWrite(chunk, ...args);
};

process.stderr.write = (chunk, ...args) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    text.split('\n').forEach(line => { if (line.trim()) pushLog('easyfind', line); });
    return _origStderrWrite(chunk, ...args);
};

// API endpoint — returns lines since the given cursor
app.get('/api/admin/logs', requireAdmin, (req, res) => {
    const cursor = parseInt(req.query.cursor, 10) || 0;
    const lines  = _logBuffer.filter(e => e.cursor > cursor);
    res.json({ cursor: _logCursor, lines });
});

// Fred log forwarding — called by Fred's Python process via HTTP so its
// stdout also appears in the log buffer (optional; works without it too)
app.post('/api/admin/logs/fred', (req, res) => {
    const { lines } = req.body;
    if (Array.isArray(lines)) {
        lines.forEach(l => pushLog('fred', String(l)));
    } else if (typeof req.body.msg === 'string') {
        pushLog('fred', req.body.msg);
    }
    res.json({ ok: true });
});

// ── Tail Fred's log and push lines into the buffer ───────────────────────
// Fred runs as a systemd service (StandardOutput=journal) so its logs
// go to journalctl, not a file. We spawn `journalctl -u fred -f` and
// pipe each line into the admin log buffer as src: "fred".
(function _tailFredLog() {
    // First try file-based paths (PM2 setups)
    const FRED_LOG_PATHS = [
        process.env.FRED_LOG_PATH || '',
        '/var/log/easyfind/fred-out.log',
        '/var/log/easyfind/fred.log',
        '/root/.pm2/logs/fred-out.log',
    ].filter(Boolean);

    for (const p of FRED_LOG_PATHS) {
        try {
            if (fs.existsSync(p)) {
                let fileSize = fs.statSync(p).size;
                console.log(`[Logs] Tailing Fred log file: ${p}`);
                setInterval(() => {
                    try {
                        const stat = fs.statSync(p);
                        if (stat.size <= fileSize) return;
                        const stream = fs.createReadStream(p, { start: fileSize, end: stat.size - 1, encoding: 'utf8' });
                        let chunk = '';
                        stream.on('data', d => { chunk += d; });
                        stream.on('end', () => {
                            fileSize = stat.size;
                            chunk.split('\n').forEach(line => { const t = line.trim(); if (t) pushLog('fred', t); });
                        });
                        stream.on('error', () => {});
                    } catch (_) {}
                }, 1500);
                return; // found a file — no need for journalctl
            }
        } catch (_) {}
    }

    // Fred uses systemd journal — spawn journalctl and stream its output
    try {
        const { spawn } = require('child_process');
        // -u fred: only Fred's unit
        // -f: follow (like tail -f)
        // -n 0: start from now, don't replay old logs
        // --output=cat: plain text, no metadata prefix
        const journal = spawn('/usr/bin/journalctl', ['-u', 'fred', '-f', '-n', '0', '--output=cat'], {
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        let buf = '';
        const onData = (data) => {
            buf += String(data);
            const lines = buf.split('\n');
            buf = lines.pop(); // keep incomplete last line
            lines.forEach(line => { const t = line.trim(); if (t) pushLog('fred', t); });
        };

        journal.stdout.on('data', onData);
        journal.stderr.on('data', onData);

        journal.on('error', (err) => {
            console.warn('[Logs] journalctl spawn error:', err.message, '— Fred logs unavailable in admin panel');
        });

        journal.on('exit', (code) => {
            if (code !== 0) console.warn(`[Logs] journalctl exited with code ${code}`);
        });

        console.log('[Logs] Streaming Fred logs via journalctl -u fred');
    } catch (err) {
        console.warn('[Logs] Cannot tail Fred logs:', err.message);
    }
})();


// ── Fred pending reply store ───────────────────────────────────────────────
// When Fred is processing slowly, we store the reply here keyed by session_id
// so the frontend can poll for it after a refresh or disconnect.
const _pendingReplies = new Map(); // session_id → { reply, ts }

// Clean up replies older than 10 minutes
setInterval(() => {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of _pendingReplies) {
        if (v.ts < cutoff) _pendingReplies.delete(k);
    }
}, 60 * 1000);

// Poll endpoint — frontend calls this after refresh to get pending reply
app.get('/api/fred/pending', (req, res) => {
    const sid = req.query.session_id;
    if (!sid) return res.json({ found: false });
    const entry = _pendingReplies.get(sid);
    if (!entry) return res.json({ found: false });
    _pendingReplies.delete(sid); // consume it
    res.json({ found: true, reply: entry.reply });
});

// ── Admin: search agents by name or email ─────────────────────────────────
app.get('/api/admin/agents/search', requireAdmin, async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ agents: [] });
    try {
        const AgentUser = require('./model/AgentUser.js');
        const regex     = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const agents    = await AgentUser.find({
            $or: [{ name: regex }, { email: regex }]
        }).select('_id name email profilePicture').limit(8).lean();
        res.json({
            agents: agents.map(a => ({
                id:             a._id.toString(),
                name:           a.name  || '',
                email:          a.email || '',
                profilePicture: a.profilePicture || null,
            }))
        });
    } catch (err) {
        console.error('[Admin agent search]', err.message);
        res.status(500).json({ agents: [] });
    }
});

// ── Admin: post property on behalf of an agent ────────────────────────────
(function _registerAdminPostProperty() {
    const multerLib = require('multer');
    const sharp     = require('sharp');
    const fss       = require('fs');
    const pathM     = require('path');

    const UPLOAD_DIR = pathM.join(__dirname, 'agent-loged', 'upload-property');
    if (!fss.existsSync(UPLOAD_DIR)) fss.mkdirSync(UPLOAD_DIR, { recursive: true });

    const adminUpload = multerLib({
        storage: multerLib.diskStorage({
            destination: (req, file, cb) => {
                fss.mkdir(UPLOAD_DIR, { recursive: true }, err => { if (err) return cb(err); cb(null, UPLOAD_DIR); });
            },
            filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname),
        }),
        fileFilter: (req, file, cb) => {
            const ext  = pathM.extname(file.originalname).toLowerCase();
            const imgs = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
            const vids = ['.mp4', '.mov', '.webm', '.avi'];
            if (file.fieldname === 'video') return vids.includes(ext) ? cb(null, true) : cb(new Error('Invalid video format'));
            return imgs.includes(ext) ? cb(null, true) : cb(new Error('Invalid image format'));
        },
        limits: { fileSize: 400 * 1024 * 1024, files: 60 },
    });

    // Process images → WebP + watermark (mirrors agent-upload.js)
    async function _adminProcessImages(files, agentId, agentName) {
        const saved = [];
        for (const file of files) {
            if (!file?.path) continue;
            const fileName  = `${agentId}_${Date.now()}_${Math.floor(Math.random() * 1000)}.webp`;
            const finalPath = pathM.join(UPLOAD_DIR, fileName);
            try {
                const meta    = await sharp(file.path).metadata();
                const origW   = meta.width  || 1200;
                const origH   = meta.height || 800;
                const imgW    = origW > 1200 ? 1200 : origW;
                const imgH    = Math.round((imgW / origW) * origH);
                const safe    = (agentName || 'Easy Find').replace(/[<>&"]/g, '');
                const fSize   = Math.max(16, Math.round(imgW * 0.024));
                const pad     = Math.round(fSize * 0.8);
                const lineH   = Math.round(fSize * 1.4);
                const boxH    = lineH * 2 + pad * 2;
                const boxW    = Math.round(imgW * 0.45);
                const boxX    = (imgW - boxW) / 2;
                const boxY    = (imgH - boxH) / 2;
                const svg     = Buffer.from(
                    `<svg width="${imgW}" height="${imgH}" xmlns="http://www.w3.org/2000/svg">` +
                    `<rect x="${boxX}" y="${boxY}" width="${boxW}" height="${boxH}" rx="8" fill="rgba(0,0,0,0.45)"/>` +
                    `<text x="${imgW/2}" y="${boxY+pad+fSize}" text-anchor="middle" font-family="Arial" font-size="${fSize}" font-weight="bold" fill="white" opacity="0.95">@${safe}</text>` +
                    `<text x="${imgW/2}" y="${boxY+pad+fSize+lineH}" text-anchor="middle" font-family="Arial" font-size="${Math.round(fSize*0.85)}" fill="#66eae3" opacity="0.9">easyfind.com.ng</text>` +
                    `</svg>`
                );
                await sharp(file.path)
                    .resize({ width: 1200, withoutEnlargement: true })
                    .composite([{ input: svg, blend: 'over' }])
                    .webp({ quality: 82, effort: 6 })
                    .toFile(finalPath);
                saved.push(fileName);
            } catch (e) {
                console.error('[Admin post-property] sharp error:', e.message);
            }
        }
        return saved;
    }

    // Compress video (mirrors agent-upload.js)
    let _ffmpeg = null;
    try {
        _ffmpeg = require('fluent-ffmpeg');
        _ffmpeg.setFfmpegPath(require('@ffmpeg-installer/ffmpeg').path);
    } catch (_) {}

    function _adminCompressVideo(inputPath, outputPath) {
        return new Promise((resolve, reject) => {
            if (!_ffmpeg) { fss.renameSync(inputPath, outputPath); return resolve(); }
            _ffmpeg(inputPath)
                .videoCodec('libx264').audioCodec('aac').audioBitrate('96k')
                .videoFilters('scale=\'min(1280,iw)\':min(720,ih):force_original_aspect_ratio=decrease')
                .outputOptions(['-crf 28', '-preset fast', '-movflags +faststart', '-pix_fmt yuv420p'])
                .output(outputPath)
                .on('end', () => { try { fss.unlinkSync(inputPath); } catch (_) {} resolve(); })
                .on('error', err => {
                    try { fss.renameSync(inputPath, outputPath); resolve(); } catch (e) { reject(e); }
                })
                .run();
        });
    }

    // Push to Fred ChromaDB (non-blocking)
    async function _adminFredIndex(post, agentUser) {
        try {
            const fredUrl = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
            await fetch(`${fredUrl}/internal/index-property`, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id:          post._id.toString(),
                    title:       post.title       || '',
                    type:        post.type        || '',
                    category:    post.category    || '',
                    price:       Number(post.price) || 0,
                    price_raw:   post.price ? `₦${Number(post.price).toLocaleString('en-NG')}` : '',
                    location:    post.location    || '',
                    beds:        post.beds  != null ? Number(post.beds)  : null,
                    baths:       post.baths != null ? Number(post.baths) : null,
                    description: post.description || '',
                    features:    Array.isArray(post.features) ? post.features : [],
                    agentName:   agentUser?.name   || post.agentName   || '',
                    agentNumber: agentUser?.number || post.agentNumber || '',
                    platform:    'Easyfind',
                    postUrl:     post.postUrl || '',
                }),
                signal: AbortSignal.timeout(8000),
            });
        } catch (e) {
            console.warn('[Admin/Fred] Index error:', e.message);
        }
    }

    app.post(
        '/api/admin/post-property',
        requireAdmin,
        adminUpload.fields([{ name: 'file', maxCount: 59 }, { name: 'video', maxCount: 1 }]),
        async (req, res) => {
            const AgentUser = require('./model/AgentUser.js');
            const AgentPost = require('./model/AgentPost.js');

            const { agentId, title, type, location, area, description } = req.body;
            const category = req.body.category;
            const price    = String(req.body.price || '').replace(/[^0-9.]/g, '');
            const beds     = req.body.beds  || null;
            const baths    = req.body.baths || null;
            const isLand   = type === 'land';

            let features = [];
            try {
                const raw = req.body.features || '[]';
                features  = JSON.parse(raw);
                if (!Array.isArray(features)) features = [String(features)];
            } catch (_) {
                features = req.body.features ? [String(req.body.features)] : [];
            }

            if (!agentId)                                        return res.status(400).json({ success: false, message: 'agentId is required.' });
            if (!title?.trim())                                  return res.status(400).json({ success: false, message: 'Title is required.' });
            if (!price || isNaN(Number(price)))                  return res.status(400).json({ success: false, message: 'A valid price is required.' });
            if (!['sale','rent','shortlet'].includes(category))  return res.status(400).json({ success: false, message: 'Invalid category.' });
            if (!type)                                           return res.status(400).json({ success: false, message: 'Property type is required.' });
            if (!location?.trim())                               return res.status(400).json({ success: false, message: 'Location is required.' });

            try {
                const agentUser = await AgentUser.findById(agentId).select('name number status').lean();
                if (!agentUser) return res.status(404).json({ success: false, message: 'Agent not found.' });

                const imageFiles = req.files?.file  || [];
                const videoFiles = req.files?.video || [];

                const imageNames = imageFiles.length
                    ? await _adminProcessImages(imageFiles, agentId, agentUser.name || '')
                    : [];

                let videoName = null;
                if (videoFiles.length > 0) {
                    const newVideoName = `${agentId}_${Date.now()}_video.mp4`;
                    const newVideoPath = pathM.join(UPLOAD_DIR, newVideoName);
                    await _adminCompressVideo(videoFiles[0].path, newVideoPath);
                    videoName = newVideoName;
                }

                const newPost = new AgentPost({
                    agentId:           agentId.toString(),
                    title:             title.trim(),
                    type,
                    category,
                    price:             Number(price),
                    location:          location.trim(),
                    beds:              isLand ? null : (beds  ? Number(beds)  : null),
                    baths:             isLand ? null : (baths ? Number(baths) : null),
                    area:              area || null,
                    description:       description || '',
                    features,
                    imageNames,
                    videoName,
                    date:              Date.now(),
                    view:              0,
                    latitude:          null,
                    longitude:         null,
                    agentNumber:       agentUser.number || 'N/A',
                    agentName:         agentUser.name   || '',
                    agentType:         'agent',
                    contactPreference: 'any',
                    platform:          'Easyfind',
                    postUrl:           null,
                });
                await newPost.save();

                const appBase   = (process.env.APP_URL || 'https://easyfind.com.ng').split(',')[0].trim();
                newPost.postUrl = `${appBase}/property?id=${newPost._id}`;
                await newPost.save();

                res.json({ success: true, postId: newPost._id.toString(), message: 'Property posted successfully.' });

                setImmediate(() => _adminFredIndex(newPost, agentUser));

            } catch (err) {
                console.error('[Admin post-property]', err);
                res.status(500).json({ success: false, message: 'Server error while posting property.' });
            }
        }
    );
})();

// ── Admin: serve post-property page ──────────────────────────────────────
app.get('/admin/post-property', requireAdmin, (req, res) => {
    res.sendFile(path.join(__dirname, 'admin', 'post-property.html'));
});

app.use((err, req, res, next) => {
    console.error('Unhandled error:', err);
    res.status(500).json({ success: false, message: 'Internal server error' });
});

app.use((req, res) => {
    res.status(404).sendFile(path.join(__dirname, '404.html'));
});

server.listen( 9001, '0.0.0.0', () => console.log(process.env.APP_URL || 'http://localhost:9001'))
