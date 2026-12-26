const multer = require('multer'); 
const {check, validationResult} = require('express-validator');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const rateLimit = require('express-rate-limit');
const AgentPost = require('../model/AgentPost.js');
const AgentUser = require('../model/AgentUser.js');
const { sendPropertyListingNotification } = require('../utils/property-notification.js');
const { sendPushToAgents, sendPushToAllAgents } = require('../utils/push.js');

// ── ffmpeg video compression ───────────────────────────────────────────────
let ffmpeg = null;
try {
    ffmpeg = require('fluent-ffmpeg');
    const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
    ffmpeg.setFfmpegPath(ffmpegPath);
    console.log('[Upload] ffmpeg ready ✓');
} catch (e) {
    console.warn('[Upload] ffmpeg not available — video will be saved without compression:', e.message);
}

/**
 * Compress a video file using ffmpeg.
 * Target: 720p max, CRF 28 (good quality/size balance), AAC audio 96k.
 * Falls back to plain rename if ffmpeg is unavailable.
 */
function compressVideo(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
        if (!ffmpeg) {
            // No ffmpeg — just rename
            fs.renameSync(inputPath, outputPath);
            return resolve();
        }
        ffmpeg(inputPath)
            .videoCodec('libx264')
            .audioCodec('aac')
            .audioBitrate('96k')
            .videoFilters('scale=\'min(1280,iw)\':min(720,ih):force_original_aspect_ratio=decrease')
            .outputOptions([
                '-crf 28',           // Quality level: 18=high, 28=good balance, 35=small
                '-preset fast',      // Encoding speed: ultrafast/fast/medium/slow
                '-movflags +faststart', // Stream-friendly MP4
                '-pix_fmt yuv420p',  // Maximum browser compatibility
            ])
            .output(outputPath)
            .on('end', () => {
                // Delete the original temp file after successful compression
                try { fs.unlinkSync(inputPath); } catch (_) {}
                resolve();
            })
            .on('error', (err) => {
                console.error('[Upload] ffmpeg compression error:', err.message);
                // Fall back to rename so upload still succeeds
                try {
                    fs.renameSync(inputPath, outputPath);
                    resolve();
                } catch (renameErr) {
                    reject(renameErr);
                }
            })
            .run();
    });
}

const ROOT = path.join(__dirname, '..');
const UPLOAD_DIR = path.join(ROOT, 'agent-loged', 'upload-property');

// ── Fred ChromaDB sync helpers ────────────────────────────────────────────────
// FRED_URL defaults to http://127.0.0.1:8000 — override via .env FRED_URL
const FRED_URL = (process.env.FRED_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');

/**
 * Push a property into Fred's ChromaDB index.
 * Called after every successful post or edit — fire-and-forget (non-blocking).
 */
async function fredIndexProperty(post, agentUser) {
    try {
        const body = {
            id:          post._id.toString(),
            title:       post.title       || '',
            type:        post.type        || '',
            category:    post.category    || '',
            price:       Number(post.price) || 0,
            price_raw:   post.price ? `₦${Number(post.price).toLocaleString('en-NG')}` : '',
            last_price:  post.lastPrice   ? Number(post.lastPrice)   : null,
            original_price: post.originalPrice ? Number(post.originalPrice) : null,
            location:    post.location    || '',
            beds:        post.beds  != null ? Number(post.beds)  : null,
            baths:       post.baths != null ? Number(post.baths) : null,
            description: post.description || '',
            features:    Array.isArray(post.features) ? post.features : [],
            inspection_time:   post.inspectionTime   || '',
            negotiation_note:  post.negotiationNote  || '',
            agentName:   agentUser?.name   || post.agentName   || '',
            agentNumber: agentUser?.number || post.agentNumber || '',
            platform:    post.platform    || 'Easyfind',
            postUrl:     post.postUrl     || '',
        };

        const res = await fetch(`${FRED_URL}/internal/index-property`, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify(body),
            signal:  AbortSignal.timeout(8000),   // 8 s max — never block the agent
        });

        if (!res.ok) {
            const text = await res.text();
            console.warn(`[Fred] Index warning for ${body.id}: ${res.status} — ${text.slice(0, 120)}`);
        }
    } catch (err) {
        // Fred may be offline — log but never crash the agent upload flow
        console.warn(`[Fred] Could not index property ${post._id}: ${err.message}`);
    }
}

/**
 * Remove a property from Fred's ChromaDB index.
 * Called after every successful delete — fire-and-forget.
 */
async function fredRemoveProperty(propertyId) {
    try {
        await fetch(`${FRED_URL}/internal/index-property/${propertyId}`, {
            method: 'DELETE',
            signal: AbortSignal.timeout(8000),
        });
    } catch (err) {
        console.warn(`[Fred] Could not remove property ${propertyId} from index: ${err.message}`);
    }
}

// Ensure upload directory exists safely
if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// Store in memory buffer so sharp can optimize pixel payloads before writing to disk
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        // Re-check at request time in case the directory was deleted
        fs.mkdir(UPLOAD_DIR, { recursive: true }, (err) => {
            if (err) return cb(err);
            cb(null, UPLOAD_DIR);
        });
    },
    filename: (req, file, cb) => {
        cb(null, Date.now() + '-' + file.originalname);
    }
});

const allowedImageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
const allowedVideoExtensions = ['.mp4', '.mov', '.webm', '.avi'];

const upload = multer({
    storage,
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (file.fieldname === 'video') {
            if (!allowedVideoExtensions.includes(ext)) {
                return cb(new Error('Only video files are allowed (.mp4, .mov, .webm, .avi)'));
            }
        } else {
            if (!allowedImageExtensions.includes(ext)) {
                return cb(new Error('Only image files are allowed (.jpg, .jpeg, .png, .gif, .webp)'));
            }
        }
        cb(null, true);
    },
    limits: {
        fileSize: 400 * 1024 * 1024, // 400MB to accommodate videos
        files: 60
    }
});

// Strict limiter for Login and OTP
const authLimiter = rateLimit({
    windowMs: 4 * 60 * 1000,
    max: 10, // 
    message: {
        success: false, 
        message: 'Our AI writer is handling high traffic right now. Please type a short description for now, or wait 5 minutes to auto-generate again.'
    },
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'development' // skip in dev
});

const AGENT_POST = (app) => {

    // Middleware to require agent authentication
    function requireAgent(req, res, next) {
        if (!req.session.agent) {
            return res.status(403).json({
                success: false,
                message: 'Agent authentication required'
            });
        }
        next();
    }

    // AI Gemini Description Generator Route ──
    app.post('/api/ai/generate-description', requireAgent, authLimiter, async (req, res) => {
        const { title, type, category, price, location, beds, baths, area, features } = req.body;
        
        // Build properties details prompt parameters
        const details = [];
        if (title) details.push(`Title: ${title}`);
        if (type) details.push(`Property Type: ${type}`);
        if (category) details.push(`Listing Category: For ${category === "rent" ? "Rent" : category === "shortlet" ? "Short-let" : "Sale"}`);
        if (price) details.push(`Price: ₦${Number(price).toLocaleString()}`);
        if (location) details.push(`Location Landmarks: ${location}`);
        if (beds && type !== 'land') details.push(`Bedrooms: ${beds}`);
        if (baths && type !== 'land') details.push(`Bathrooms: ${baths}`);
        if (area) details.push(`Plot Area: ${area}`);
        if (features) details.push(`Aesthetic Features/Amenities: ${features}`);
        
        const prompt = `Write a highly compelling, professional, engaging, and elegant real estate property description for this property listing. 

Here are the specification details:
${details.map(d => `- ${d}`).join('\n')}

Guidelines:
1. Tone: Sophisticated, persuasive, welcoming, and polished real estate dialect.
2. Structure: A single, continuous paragraph.
3. Length: Approximately 100 to 100 words.
4. Output ONLY the raw descriptive write-up. Absolutely DO NOT wrap in quotes, DO NOT prepend introductions like "Here is...", and DO NOT use markdown headers or lists. Start right with the text.`;

        try {
            const apiKey = process.env.GEMINI_API_KEY;
            if (!apiKey) {
                return res.status(500).json({
                    success: false,
                    message: "Failed to connect with the AI. please try again later."
                });
            }

            // Standard, robust HTTP Call to Google Gemini Web Service using the modern gemini-2.5-flash model
            const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    contents: [{
                        parts: [{ text: prompt }]
                    }]
                })
            });

            const data = await response.json();
            
            if (data.candidates && data.candidates[0]?.content?.parts?.[0]?.text) {
                const description = data.candidates[0].content.parts[0].text.trim();
                res.json({
                    success: true,
                    description: description
                });
            } else {
                console.error("Gemini Response Error Stack:", data);
                res.status(500).json({
                    success: false,
                    message: "Our AI writer is handling high traffic right now. Please type a short description for now, or wait 5 minutes to auto-generate again."
                });
            }
        } catch (error) {
            console.error("Gemini Connection Error:", error);
            res.status(500).json({
                success: false,
                message: "Failed to connect with the AI. please try again later."
            });
        }
    });

async function processAndSaveImages(files, agentId, agentName = '') {
    const savedFilenames = [];

    // 'files' comes from req.files, which now contain a .path property
    for (const file of files) {
        // With diskStorage, we check for file.path instead of file.buffer
        if (!file || !file.path) {
            console.warn("Skipping an invalid file: no path found.");
            continue;
        }

        const fileName = `${agentId}_${Date.now()}_${Math.floor(Math.random() * 1000)}.webp`;
        const finalPath = path.join(UPLOAD_DIR, fileName);

        try {
            // 1. Get metadata from the saved disk file
            const meta = await sharp(file.path).metadata();
            const origWidth = meta.width || 1200;
            const origHeight = meta.height || 800;

            let imgWidth = origWidth > 1200 ? 1200 : origWidth;
            let imgHeight = Math.round((imgWidth / origWidth) * origHeight);

            // 2. SVG Watermark (your existing logic)
            const safeName = (agentName || 'Easy Find').replace(/[<>&"]/g, '');
            const fontSize = Math.max(16, Math.round(imgWidth * 0.024));
            const padding = Math.round(fontSize * 0.8);
            const lineHeight = Math.round(fontSize * 1.4);
            const boxH = lineHeight * 2 + padding * 2;
            const boxW = Math.round(imgWidth * 0.45);
            const boxX = (imgWidth - boxW) / 2;
            const boxY = (imgHeight - boxH) / 2;

            const svgWatermark = Buffer.from(`
                <svg width="${imgWidth}" height="${imgHeight}" xmlns="http://www.w3.org/2000/svg">
                    <rect x="${boxX}" y="${boxY}" width="${boxW}" height="${boxH}" rx="8" ry="8" fill="rgba(0, 0, 0, 0.45)"/> 
                    <text x="${imgWidth/2}" y="${boxY + padding + fontSize}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${fontSize}" font-weight="bold" fill="white" opacity="0.95">@${safeName}</text>
                    <text x="${imgWidth/2}" y="${boxY + padding + fontSize + lineHeight}" text-anchor="middle" font-family="Arial, sans-serif" font-size="${Math.round(fontSize * 0.85)}" fill="#66eae3" opacity="0.9">easyfind.com.ng</text>
                </svg>
            `);

            // 3. Process using the disk file path
            await sharp(file.path)
                .resize({ width: 1200, withoutEnlargement: true })
                .composite([{ input: svgWatermark, blend: 'over' }])
                .webp({ quality: 65, effort: 6 })
                .toFile(finalPath);

            savedFilenames.push(fileName);
        } catch (sharpError) {
            console.error("Sharp processing error:", sharpError);
        }
    }
    return savedFilenames;
}

    // Post request
    app.post('/api/agent/post', requireAgent, upload.fields([{ name: 'file', maxCount: 59 }, { name: 'video', maxCount: 1 }]), [
        check('title').notEmpty().trim().escape(),
        check('type').notEmpty().trim().escape(),
        check('category').notEmpty().isIn(['sale', 'rent', 'shortlet']).withMessage('Invalid category'),
        check('price').notEmpty().customSanitizer(v => String(v).replace(/[^0-9.]/g, '')).isFloat({ min: 0 }),
        check('location').notEmpty().trim().escape(),
        check('beds').optional({ checkFalsy: true }).isNumeric().trim().escape(),
        check('baths').optional({ checkFalsy: true }).isNumeric().trim().escape(),
        check('area').optional({ checkFalsy: true }).trim(),
        check('description').trim().escape().isLength({ max: 5000 }),
        check('features').trim().escape().isLength({ max: 1000 }),
        check('latitude').notEmpty().withMessage('Map coordinates are required. Please pin your property on the map.'),
        check('longitude').notEmpty().withMessage('Map coordinates are required. Please pin your property on the map.'),
        check('lastPrice').optional({ checkFalsy: true }).customSanitizer(v => String(v).replace(/[^0-9.]/g, '')).isFloat({ min: 0 }),
        check('inspectionTime').optional({ checkFalsy: true }).trim().isLength({ max: 200 }),
        check('negotiationNote').optional({ checkFalsy: true }).trim().isLength({ max: 300 }),
    ], async (req, res) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            console.log('Validation errors:', errors.array());
            return res.status(422).json({ 
                success: false,
                message: "Validation failed" 
            });
        }

        const { title, type, category, location, beds, baths, area, description, features } = req.body;
        // Strip any formatting characters (commas, ₦, spaces) from price before saving
        const price = String(req.body.price || '').replace(/[^0-9.]/g, '');
        const lastPrice = String(req.body.lastPrice || '').replace(/[^0-9.]/g, '') || null;
        const inspectionTime  = req.body.inspectionTime  ? String(req.body.inspectionTime).trim().slice(0, 200)   : null;
        const negotiationNote = req.body.negotiationNote ? String(req.body.negotiationNote).trim().slice(0, 300) : null;
        const isLand = type === 'land';
        const agentId   = req.session.agent.id;
        const agentName = req.session.agent.name || '';

        try {

            // Fetch agent for all gate checks
            const agentUser = await AgentUser.findById(agentId).select('stand number name').lean();
            const isVerified = agentUser?.stand && agentUser.stand.toLowerCase() === 'verified agent';

            // ── Gate 1: unverified agents capped at 5 posts per calendar month ──
            if (!isVerified) {
                const now       = new Date();
                const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
                const monthEnd   = new Date(now.getFullYear(), now.getMonth() + 1, 1);

                const monthlyCount = await AgentPost.countDocuments({
                    agentId: agentId.toString(),
                    date:    { $gte: monthStart, $lt: monthEnd }
                });

                if (monthlyCount >= 5) {
                    return res.status(403).json({
                        success: false,
                        message: 'Unverified agents can only post 5 properties per month. Get verified to post unlimited properties.',
                        limitReached: true
                    });
                }
            }

            // ── Gate 2: verified badge required for listings ≥ ₦1M ─────────────
            if (Number(price) >= 1000000 && !isVerified) {
                return res.status(403).json({
                    success: false,
                    message: 'Account verification is required to list properties priced at ₦1,000,000 or above.'
                });
            }
            // Process and compress files through memory buffer loop pipeline
            const imageFiles = (req.files && req.files['file']) ? req.files['file'] : [];
            const videoFiles = (req.files && req.files['video']) ? req.files['video'] : [];

            const imageNames = imageFiles.length ? await processAndSaveImages(imageFiles, agentId, agentName) : [];

            // Save video — rename to a clean filename, keep original extension
            // Save and compress video — always output as .mp4
            let videoName = null;
            if (videoFiles.length > 0) {
                const videoFile = videoFiles[0];
                const newVideoName = `${agentId}_${Date.now()}_video.mp4`;
                const newVideoPath = path.join(UPLOAD_DIR, newVideoName);
                await compressVideo(videoFile.path, newVideoPath);
                videoName = newVideoName;
            }

            const newPost = new AgentPost({
                agentId,
                title,
                type,
                category,
                price,
                lastPrice:    lastPrice ? Number(lastPrice) : null,
                originalPrice: Number(price) || null,   // snapshot of first listed price
                location,
                beds:  isLand ? null : (beds  || null),
                baths: isLand ? null : (baths || null),
                area,
                description,
                features,
                inspectionTime,
                negotiationNote,
                imageNames: imageNames,
                videoName:  videoName,
                date: Date.now(), 
                view: 0,
                latitude:  req.body.latitude  ? parseFloat(req.body.latitude)  : null,
                longitude: req.body.longitude ? parseFloat(req.body.longitude) : null,
                // ── Easyfind platform metadata ─────────────────────────────
                agentNumber:       agentUser?.number || 'N/A',
                agentName:         agentUser?.name   || agentName || '',
                agentType:         'agent',
                contactPreference: 'any',
                platform:          'Easyfind',
                postUrl:           null,   // set after save (needs the _id)
                trustScore:        null,
                riskLevel:         null,
            }); 
            
            await newPost.save();

            // Set the canonical postUrl now that we have the _id
            const appBase = (process.env.APP_URL || 'https://easyfind.com.ng').split(',')[0].trim();
            newPost.postUrl = `${appBase}/property?id=${newPost._id}`;
            await newPost.save();
    
            res.json({
                success: true,
                postID: newPost
            });

            // ── Non-blocking post-save tasks ──────────────────────────────
            setImmediate(async () => {
                // 1. Update Fred's ChromaDB index with the new property
                await fredIndexProperty(newPost, agentUser);

                // Send email notification to agent
                try {
                    const agent = await AgentUser.findById(agentId).select('email name').lean();
                    if (agent?.email) {
                        await sendPropertyListingNotification({
                            agentEmail:  agent.email,
                            agentName:   agent.name || agentName,
                            title:       title || 'Your Property',
                            type:        type  || 'property',
                            category:    category || 'sale',
                            price:       price,
                            location:    location || '',
                            propertyId:  newPost._id.toString()
                        });
                    }

                    // Push notification to agent — confirmed their listing is live
                    await sendPushToAgents({
                        agentIds: [agentId.toString()],
                        title:    '✅ Your property is now live!',
                        message:  `"${title || type || 'Your property'}" in ${location || 'Enugu'} has been published successfully.`,
                        url:      `${process.env.APP_URL?.split(',')[0] || 'https://easyfind.com.ng'}/property?id=${newPost._id}`,
                    });

                    // Push notification to ALL users — new property alert
                    const priceFormatted = price ? `₦${Number(price).toLocaleString('en-NG')}` : '';
                    await sendPushToAllAgents({
                        title:   `🏠 New ${type || 'property'} just listed!`,
                        message: `${priceFormatted ? priceFormatted + ' — ' : ''}${location || 'Enugu'}. Check it out on Easy Find.`,
                        url:     `${process.env.APP_URL?.split(',')[0] || 'https://easyfind.com.ng'}/property?id=${newPost._id}`,
                    });
                } catch (emailErr) {
                    console.error('[Mailer] Failed to send listing notification:', emailErr.message);
                }
            });
        } catch (error) {
            console.error('Error uploading property:', error);
            res.status(500).json({
                success: false,
                message: 'Server Error'
            });
        }
    });

    // Get request for agent only (With memory-safe boundary tracking)
    app.get('/api/agent/property', requireAgent, async (req, res) => {
        const page = parseInt(req.query.page) || 1; 
        const limit = 8;
        const skip = (page - 1) * limit;

        try {
            const agentId = req.session.agent.id;

            // Run total count along with the paginated query to calculate limits
            const [agentPost, agentUser, totalCount] = await Promise.all([
                AgentPost.find({ agentId }).sort({ date: -1 }).skip(skip).limit(limit).lean(),
                AgentUser.findById(agentId).select('stand').lean(),
                AgentPost.countDocuments({ agentId })
            ]);

            const stand = agentUser?.stand || '';
            const posts = agentPost.map(p => ({ ...p, stand }));

            // Determine if there are more posts waiting on a next page slice
            const hasMore = skip + posts.length < totalCount;

            res.json({ 
                success: true, 
                property: posts, 
                totalPosts: totalCount,
                hasMore: hasMore 
            });
        } catch(err) {
            res.status(500).json({ success: false, message: 'Error loading properties' });
        }
    });

    // GET Request for all properties (supports pagination via ?page=1&limit=20)
    app.get('/api/post/property', async (req, res) => {
        try {
            const now   = new Date();
            const page  = Math.max(1, parseInt(req.query.page)  || 1);
            const limit = Math.min(40, parseInt(req.query.limit) || 20);
            const skip  = (page - 1) * limit;

            // NOTE: First stage filters to only valid 24-char hex ObjectId strings
            // so $toObjectId never receives 'scraped', 'facebook_scraper_system', etc.
            const pipeline = [
                { $match: { agentId: { $regex: /^[a-f\d]{24}$/i } } },
                { $addFields: { agentObjId: { $toObjectId: '$agentId' } } },
                { 
                    $lookup: { 
                        from: 'agentusers', 
                        localField: 'agentObjId', 
                        foreignField: '_id', 
                        as: 'agent' 
                    } 
                },
                { $unwind: '$agent' },
                { $match: { 'agent.status': 'active' } },
                {
                    $addFields: {
                        isVerified: { $eq: ['$agent.stand', 'Verified Agent'] },
                        priority: {
                            $cond: [
                                { $and: [{ $eq: ['$boostPost', true] }, { $gt: ['$boostPostExpiry', now] }] }, 
                                1, 
                                { 
                                    $cond: [
                                        { $and: [{ $eq: ['$agent.boostAccount', true] }, { $gt: ['$agent.boostAccountExpiry', now] }] }, 
                                        2, 
                                        3  
                                    ]
                                }
                            ]
                        }
                    }
                },
                { $sort: { priority: 1, _id: -1 } },
                { $skip: skip },
                { $limit: limit },
                { $addFields: { stand: '$agent.stand' } },
                { $project: { agent: 0, agentObjId: 0 } }
            ];

            // Count total active properties for hasMore
            const [properties, totalCount] = await Promise.all([
                AgentPost.aggregate(pipeline),
                AgentPost.aggregate([
                    { $match: { agentId: { $regex: /^[a-f\d]{24}$/i } } },
                    { $addFields: { agentObjId: { $toObjectId: '$agentId' } } },
                    { $lookup: { from: 'agentusers', localField: 'agentObjId', foreignField: '_id', as: 'agent' } },
                    { $unwind: '$agent' },
                    { $match: { 'agent.status': 'active' } },
                    { $count: 'total' }
                ])
            ]);

            const total   = totalCount[0]?.total || 0;
            const hasMore = skip + properties.length < total;

            return res.json({ success: true, property: properties, hasMore, total, page });

        } catch (err) {
            console.error('[POST/PROPERTY] error:', err);
            return res.status(500).json({ success: false, message: 'Error loading properties' });
        }
    });

    // GET Request for verified and boosted properties (shuffled)
    app.get('/api/post/property/featured', async (req, res) => {
        try {
            const now = new Date();
    
            const pipeline = [
                { $match: { agentId: { $regex: /^[a-f\d]{24}$/i } } },
                { $addFields: { agentObjId: { $toObjectId: '$agentId' } } },
                { $lookup: { from: 'agentusers', localField: 'agentObjId', foreignField: '_id', as: 'agent' } },
                { $unwind: '$agent' },
                { $match: { 'agent.status': 'active', 'agent.stand': 'Verified Agent' } },
                { $addFields: { randomSort: { $rand: {} } } },
                { $sort: { randomSort: 1 } },
                { $project: { agent: 0, agentObjId: 0, randomSort: 0 } }
            ];
    
            const properties = await AgentPost.aggregate(pipeline);
            return res.json({ success: true, property: properties });
    
        } catch (err) {
            console.error('[POST/PROPERTY/FEATURED] error:', err);
            return res.status(500).json({ success: false, message: 'Error loading featured properties' });
        }
    });

    // Get request for agent public profile
    app.get('/api/get/postForPublicAgentProfile/:id', async (req, res) => {
        const id = req.params.id;
        const page = parseInt(req.query.page) || 1; 
        const limit = 8;
        const skip = (page - 1) * limit;
        
        try {
            const [property, agentUser, totalCount] = await Promise.all([
                AgentPost.find({ agentId: id }).sort({ date: -1 }).skip(skip).limit(limit).lean(),
                AgentUser.findById(id).select('stand').lean(),
                AgentPost.countDocuments({ agentId: id })
            ]);

            if (!property) return res.json({ success: false, message: 'No property listed' });

            const stand = agentUser?.stand || '';
            const posts = property.map(p => ({ ...p, stand }));

            // Determine if there are more posts waiting on a next page slice
            const hasMore = skip + posts.length < totalCount;

            res.json({ 
                success: true, 
                property: posts,
                totalPosts: totalCount,
                hasMore: hasMore 
            });
        } catch (error) {
            console.error('Error Loading public agent post:', error);
            res.json({ success: false, message: 'Error loading property' });
        }
    });

    // Delete post by agent only 
    app.delete('/api/agent/property/:id', requireAgent, async (req, res) => {
        try {
            const agentId    = req.session.agent.id;
            const propertyId = req.params.id;

            const agentPost = await AgentPost.findById(propertyId);

            if (!agentPost) {
                return res.status(404).json({ success: false, message: 'Property not found' });
            }

            if (agentPost.agentId.toString() !== agentId.toString()) {
                return res.status(403).json({ success: false, message: 'Not authorized to delete this property' });
            }

            if (agentPost.imageNames && agentPost.imageNames.length) {
                agentPost.imageNames.forEach(img => {
                    const imgPath = path.join(UPLOAD_DIR, img);
                    try { fs.unlinkSync(imgPath); } catch (_) {}
                });
            }
            await AgentPost.findByIdAndDelete(propertyId);

            // Remove from Fred's ChromaDB index (non-blocking)
            setImmediate(() => fredRemoveProperty(propertyId));

            res.json({ success: true, message: 'Property deleted' });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Error deleting property' });
        }
    });

    // Total view for post
    app.get('/api/agent/views', requireAgent, async (req, res) => {
        const agentId = req.session.agent.id;
        try {
            const result = await AgentPost.aggregate([
                { $match: { agentId: agentId.toString() } },
                { $group: { _id: null, totalViews: { $sum: '$view' } } }
            ]);
            res.json({ success: true, totalViews: result[0]?.totalViews || 0 });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Error fetching views' });
        }
    });

    // Find each property by id params
    app.get('/api/view/property/:id', async (req, res) => {
        const id = req.params.id;
        
        try {
            const agentPost = await AgentPost.findById(id).lean();
            
            if (!agentPost) {
                return res.status(404).json({
                    success: false,
                    message: 'Property not found'
                });
            }

            const agentUser = await AgentUser.findById(agentPost.agentId).select('stand').lean();
            agentPost.stand = agentUser?.stand || '';
            
            res.json({ success: true, property: agentPost });
        } catch (error) {
            console.error('Error fetching property:', error.message);
            res.status(500).json({
                success: false,
                message: 'Error on loading post by id'
            });
        }
    });

    // Edit property post
    app.patch('/api/edit/post/:id', requireAgent, upload.fields([{ name: 'file', maxCount: 59 }, { name: 'video', maxCount: 1 }]), [
        check('title').notEmpty().withMessage('Title is required').trim().escape(),
        check('type').notEmpty().withMessage('Property type is required').trim().escape(),
        check('category').notEmpty().isIn(['sale', 'rent', 'shortlet']).withMessage('Invalid category'),
        check('price').notEmpty().customSanitizer(v => String(v).replace(/[^0-9.]/g, '')).isFloat({ min: 0 }).withMessage('Price must be a valid number'),
        check('location').notEmpty().withMessage('Location is required').trim().escape(),
        check('beds').optional({ checkFalsy: true }).isNumeric().withMessage('Beds must be a number'),
        check('baths').optional({ checkFalsy: true }).isNumeric().withMessage('Baths must be a number'),
        check('area').optional({ checkFalsy: true }).trim().escape(),
        check('description').trim().escape().isLength({ max: 5000 }),
        check('features').trim().escape().isLength({ max: 1000 }),
        check('lastPrice').optional({ checkFalsy: true }).customSanitizer(v => String(v).replace(/[^0-9.]/g, '')).isFloat({ min: 0 }),
        check('inspectionTime').optional({ checkFalsy: true }).trim().isLength({ max: 200 }),
        check('negotiationNote').optional({ checkFalsy: true }).trim().isLength({ max: 300 }),
    ], async (req, res) => {
        
        const error = validationResult(req);
        if (!error.isEmpty()) {
            console.error('Validation errors:', error.array());
            return res.status(422).json({
                success: false,
                message: 'Validation failed',
                errors: error.array()
            });
        }
    
        const { title, type, category, location, beds, baths, area, description, features, latitude, longitude } = req.body;
        // Strip any formatting characters (commas, ₦, spaces) from price before saving
        const price = String(req.body.price || '').replace(/[^0-9.]/g, '');
        const lastPrice = String(req.body.lastPrice || '').replace(/[^0-9.]/g, '') || null;
        const inspectionTime  = req.body.inspectionTime  ? String(req.body.inspectionTime).trim().slice(0, 200)  : null;
        const negotiationNote = req.body.negotiationNote ? String(req.body.negotiationNote).trim().slice(0, 300) : null;
        const isLand = type === 'land';
        const agentId = req.session.agent.id;
        if (!agentId) {
            return res.status(401).json({ success: false, message: 'Session expired. Please log in again.' });
        }
        
        // Ensure keepImages handles multi-input text blocks or arrays correctly
        const keepImages = req.body.keepImages
            ? (Array.isArray(req.body.keepImages) ? req.body.keepImages : [req.body.keepImages])
            : [];
    
        try {

            // Check if agent is verified before allowing edits >= 1M
            const agentUser = await AgentUser.findById(agentId).select('stand number name').lean();
            const isVerified = agentUser?.stand && agentUser.stand.toLowerCase() === 'verified agent';
            if (Number(price) >= 1000000 && !isVerified) {
                return res.status(403).json({
                    success: false,
                    message: 'Account verification is required to update properties priced at ₦1,000,000 or above.'
                });
            }
            const id = req.params.id;
            const agentPost = await AgentPost.findById(id);
    
            if (!agentPost) {
                return res.status(404).json({ success: false, message: 'Property not found' });
            }
            
            if (agentPost.agentId.toString() !== agentId.toString()) {
                return res.status(403).json({ success: false, message: 'Not authorized to edit this listing' });
            }
    
            // Cleanly compress new image files if uploaded during patch update edit requests
            const newImageNames = req.files && req.files['file'] && req.files['file'].length 
                ? await processAndSaveImages(req.files['file'], agentId, req.session.agent.name || 'Easy Find Agent') 
                : [];
                
           const combinedImages = [...new Set([...keepImages, ...newImageNames])];

            // Handle video — compress new one, or delete existing if removeVideo flag sent
            const videoFiles = req.files && req.files['video'] ? req.files['video'] : [];
            if (videoFiles.length > 0) {
                // Delete old video file if one exists
                if (agentPost.videoName) {
                    try { fs.unlinkSync(path.join(UPLOAD_DIR, agentPost.videoName)); } catch (_) {}
                }
                const newVideoName = `${agentId}_${Date.now()}_video.mp4`;
                const newVideoPath = path.join(UPLOAD_DIR, newVideoName);
                await compressVideo(videoFiles[0].path, newVideoPath);
                agentPost.videoName = newVideoName;
            } else if (req.body.removeVideo === '1') {
                // Agent explicitly removed the video
                if (agentPost.videoName) {
                    try { fs.unlinkSync(path.join(UPLOAD_DIR, agentPost.videoName)); } catch (_) {}
                }
                agentPost.videoName = null;
            }
    
            // Update fields safely
            agentPost.title = title;
            agentPost.type = type;
            agentPost.category = category;
            agentPost.price = Number(price);
            agentPost.location = location;
            
            // Handle numbers vs land listings safely
            agentPost.beds = isLand ? null : (beds ? Number(beds) : null);
            agentPost.baths = isLand ? null : (baths ? Number(baths) : null);
            
            agentPost.area = area || null;
            agentPost.description = description;
            agentPost.features = features;
            agentPost.lastPrice       = lastPrice ? Number(lastPrice) : (agentPost.lastPrice ?? null);
            agentPost.inspectionTime  = inspectionTime  !== null ? inspectionTime  : (agentPost.inspectionTime  ?? null);
            agentPost.negotiationNote = negotiationNote !== null ? negotiationNote : (agentPost.negotiationNote ?? null);

            // Update Map Coordinates safely!
            agentPost.latitude = latitude ? parseFloat(latitude) : null;
            agentPost.longitude = longitude ? parseFloat(longitude) : null;

            // Keep platform metadata in sync with latest agent profile data
            agentPost.agentNumber = agentUser?.number || agentPost.agentNumber || 'N/A';
            agentPost.agentName   = agentUser?.name   || agentPost.agentName   || '';
            agentPost.platform    = agentPost.platform || 'Easyfind';
            agentPost.agentType   = agentPost.agentType   || 'agent';
            agentPost.contactPreference = agentPost.contactPreference || 'any';
            
            // Fix: Assign to the correct collection model schema reference field array name
            if (typeof agentPost.imageName !== 'undefined') {
                agentPost.imageName = combinedImages;
            } else {
                agentPost.imageNames = combinedImages;
            }
            
            agentPost.date = Date.now();
            
            await agentPost.save();

            // Sync Fred's ChromaDB index with the updated property (non-blocking)
            const agentUserForFred = await AgentUser.findById(agentId).select('name number').lean();
            setImmediate(() => fredIndexProperty(agentPost, agentUserForFred));

            return res.status(200).json({
                success: true,
                message: 'Listing updated successfully!',
                property: agentPost
            });
            
        } catch (error) {
            console.error('Property edit Error:', error);
            return res.status(500).json({
                success: false,
                message: 'Internal server error processing edits.'
            });
        }
    });

    // Find related property
    app.get('/api/property/related/:id', async (req, res) => {
        const id   = req.params.id;
        const page = parseInt(req.query.page) || 1;
        const limit = 8;
        const skip  = (page - 1) * limit;

        try {
            const post = await AgentPost.findById(id).lean();
            if (!post) return res.json({ success: false, message: 'Property did not exist' });

            // Only return posts from active agents
            const activeAgents = await AgentUser.find({ status: 'active' })
                .select('_id stand')
                .lean();
            const activeIds  = activeAgents.map(a => a._id.toString());
            const standMap   = {};
            activeAgents.forEach(a => { standMap[a._id.toString()] = a.stand || ''; });

            // Primary filter: same category + type, same or nearby location, not closed
            const filter = {
                _id:      { $ne: post._id },
                agentId:  { $in: activeIds },
                isClosed: { $ne: true },
                category: post.category,
                type:     post.type,
            };

            // Try location match (case-insensitive) if available
            if (post.location && post.location !== 'Enugu') {
                // Extract first meaningful word from location for a broader match
                const locWord = post.location.trim().split(/[\s,]+/)[0];
                filter.location = { $regex: locWord, $options: 'i' };
            }

            let related = await AgentPost.find(filter)
                .sort({ boostPost: -1, date: -1 })
                .skip(skip)
                .limit(limit)
                .lean();

            // If not enough results, fall back to same category only (drop type + location filter)
            if (related.length < 4) {
                const fallbackFilter = {
                    _id:      { $ne: post._id },
                    agentId:  { $in: activeIds },
                    isClosed: { $ne: true },
                    category: post.category,
                };
                related = await AgentPost.find(fallbackFilter)
                    .sort({ boostPost: -1, date: -1 })
                    .skip(skip)
                    .limit(limit)
                    .lean();
            }

            const posts = related.map(p => ({ ...p, stand: standMap[p.agentId] || '' }));
            res.json({ success: true, related: posts });

        } catch (error) {
            console.error('Error on related property:', error);
            res.json({ success: false, message: 'Error loading related' });
        }
    });

// Toggle Deal status (Close / Reopen property)
    app.patch('/api/agent/property/:id/deal', requireAgent, async (req, res) => {
        try {
            const agentId = req.session.agent.id;
            const propertyId = req.params.id;
            const { isClosed } = req.body; // Expects a boolean value

            const agentPost = await AgentPost.findById(propertyId);

            if (!agentPost) {
                return res.status(404).json({ success: false, message: 'Property not found' });
            }

            if (agentPost.agentId.toString() !== agentId.toString()) {
                return res.status(403).json({ success: false, message: 'Not authorized to modify this property' });
            }

            agentPost.isClosed = !!isClosed;
            
            // Record when the listing was closed, or reset it if reopened
            agentPost.closedAt = isClosed ? new Date() : null; 
            
            await agentPost.save();

            res.json({ 
                success: true, 
                message: isClosed ? 'Listing marked as taken!' : 'Listing successfully reopened.',
                isClosed: agentPost.isClosed 
            });
        } catch (err) {
            console.error('[DEAL_TOGGLE] Error:', err);
            res.status(500).json({ success: false, message: 'Error updating deal status.' });
        }
    });

    app.get('/sitemap.xml', async (req, res) => {
        try {
            const properties = await AgentPost.find({}, '_id date'); // Only fetch what you need for better performance
            
            // Include the xmlns attribute, or Google might reject the file
            let xml = `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url>
            <loc>https://easyfind.com.ng/</loc>
            <changefreq>daily</changefreq>
            <priority>1.0</priority>
        </url>
        <url>
            <loc>https://easyfind.com.ng/fred-ai</loc>
            <changefreq>weekly</changefreq>
            <priority>0.9</priority>
        </url>`;
    
            properties.forEach(p => {
                // Using ISO date format for lastmod helps Google know when it was updated
                const lastMod = p.date ? p.date.toISOString() : new Date().toISOString();
                xml += `
        <url>
            <loc>https://easyfind.com.ng/property/?id=${p._id}</loc>
            <lastmod>${lastMod}</lastmod>
            <changefreq>weekly</changefreq>
            <priority>0.8</priority>
        </url>`;
            });
    
            xml += `\n</urlset>`;
            
            res.header('Content-Type', 'application/xml');
            res.send(xml);
        } catch (err) {
            console.error("Sitemap error:", err);
            res.status(500).send('Error generating sitemap');
        }
    });

    app.use((err, req, res, next) => {
        if (err instanceof multer.MulterError) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({
                    success: false,
                    message: 'Images is too large. Maximum size allowed is 30 MB.'
                });
            }
        }
        if (err) {
            return res.status(400).json({
                success: false,
                message: err.message
            });
        }
        next();
    });

};

module.exports = AGENT_POST;

// Delete the original that is not .webp
setInterval(() => {
    fs.readdir(UPLOAD_DIR, (err, files) => {
        if (err) return;

        files.forEach(file => {
            // Only act on temp files — keep final .webp images and .mp4 videos
            if (!file.endsWith('.webp') && !file.endsWith('.mp4')) {
                const filePath = path.join(UPLOAD_DIR, file);
                
                // Check if file is at least 5 minutes old before deleting
                fs.stat(filePath, (err, stats) => {
                    if (err) return;
                    const fiveMinutes = 5 * 60 * 1000;
                    if (Date.now() - stats.ctime.getTime() > fiveMinutes) {
                        // Silent deletion: if it fails (due to lock), do nothing.
                        fs.unlink(filePath, () => {}); 
                    }
                });
            }
        });
    });
}, 60 * 1000);

// Background Auto-Clean: Deletes closed properties older than 2 weeks (14 days)
const autoDeleteClosedProperties = async () => {
    try {
        const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
        
        // Find all documents marked closed where the closure date is older than 14 days
        const expiredPosts = await AgentPost.find({
            isClosed: true,
            closedAt: { $lte: twoWeeksAgo }
        });

        if (expiredPosts.length === 0) return;

        console.log(`[Auto-Clean] Found ${expiredPosts.length} expired closed properties. Purging listings...`);

        for (const post of expiredPosts) {
            // 1. Delete associated optimized images from storage safely
            if (post.imageNames && post.imageNames.length) {
                post.imageNames.forEach(img => {
                    const imgPath = path.join(UPLOAD_DIR, img);
                    try {
                        if (fs.existsSync(imgPath)) {
                            fs.unlinkSync(imgPath);
                        }
                    } catch (err) {
                        console.error(`[Auto-Clean] Failed to delete file ${img}:`, err.message);
                    }
                });
            }
            
            // 2. Erase the listing document from the collection
            await AgentPost.findByIdAndDelete(post._id);

            // 3. Remove from Fred's ChromaDB index
            setImmediate(() => fredRemoveProperty(post._id.toString()));
        }

        console.log(`[Auto-Clean] Successfully purged ${expiredPosts.length} expired listings.`);
    } catch (err) {
        console.error('[Auto-Clean] Error executing backgrounds clean-up task:', err);
    }
};

// Initiate task 5 seconds after startup, then run once every 24 hours
setTimeout(autoDeleteClosedProperties, 5000);
setInterval(autoDeleteClosedProperties, 24 * 60 * 60 * 1000);