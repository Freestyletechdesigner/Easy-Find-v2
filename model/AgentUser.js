const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const agentSchema = new mongoose.Schema({
    name: {
        type: String,
        trim: true
    },
    email: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        lowercase: true,
        match: [/^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/, 'Please fill a valid email address']
    },
    password: {
        type: String,
        required: true,
        minlength: 6
    },
    passwordResetAt: {
        type: Date,
    },
    number: {
        type: String,
        required: true,
        sparse: true,
        trim: true
    },
    profilePicture: {
        type: String
    },
    status: {
        type: String
    },
    stand: {
        type: String
    },
    bio: {
        type: String
    },
    registrationDate: {
        type: Date,
        default: Date.now
    },
    lastLogin: {
        type: Date,
        default: Date.now
    },
    loginCount: {
        type: Number
    },
    ipAddress: {
        type: String,
    },
    boostAccount: {
        type: Boolean,
        default: false
    },
    boostAccountExpiry: {
        type: Date,
        default: null
    },
    boostPlan: {
        type: String,
        default: null   // e.g. 'profile_basic' | 'profile_premium'
    },
    // VERIFICATION FIELDS
    verifyPayment: {
        type: Boolean,
        default: false
    },
    isVerified: { 
        type: Boolean, 
        default: false 
    },

    // ── VERIFICATION SUBSCRIPTION ─────────────────────────────────────────
    // Plan chosen at checkout: 'monthly' | 'yearly' | null
    verifySubscriptionPlan: {
        type: String,
        default: null
    },
    // 'active' | 'expired' | 'cancelled' | null
    verifySubscriptionStatus: {
        type: String,
        default: null
    },
    // When the current subscription period ends (or null if none)
    verifySubscriptionExpiry: {
        type: Date,
        default: null
    },
    // Set to true by admin — grants free permanent verification, no payment required
    verifyFreeForever: {
        type: Boolean,
        default: false
    },

    // The data returned from Dojah/NIMC after Face ID & NIN check
    verificationData: {
        firstName: { type: String },
        lastName: { type: String },
        dob: { type: String },
        vNIN: { type: String }, // Virtual NIN provided
        gender: { type: String },
        
        // Photos for scam protection
        nimcPhoto: { type: String },   // The official government photo
        selfiePhoto: { type: String }, // The "moving face" photo from the live session
        
        // Audit trail
        referenceId: { type: String, unique: true, sparse: true },
        livenessScore: { type: Number },
        verifiedAt: { type: Date }
    },

    // Security flags for managing potential scammers
    isBlacklisted: { 
        type: Boolean, 
        default: false 
    },

    // ── PARTNERSHIP BADGE ─────────────────────────────────────────────────
    partnerBadge: {
        type: Boolean,
        default: false
    },
    partnerBadgeGrantedAt: {
        type: Date,
        default: null
    },
    partnerBadgeNote: {
        type: String,
        default: ''
    },

    // Unique referral code generated when badge is granted
    referralCode: {
        type: String,
        unique: true,
        sparse: true,
        default: undefined   // must be undefined not null — sparse index skips undefined/missing fields
    },

    // Agent who referred this agent (partner's _id string)
    referredBy: {
        type: String,
        default: null
    },

    // Accumulated partner earnings (in Naira) — increases with every 30% cut
    partnerEarnings: {
        type: Number,
        default: 0
    },

    // Amount already withdrawn
    partnerWithdrawn: {
        type: Number,
        default: 0
    }
});

agentSchema.pre('save', async function() {
    if (!this.isModified('password')) return;
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
});

agentSchema.methods.comparePassword = async function(candidatePassword) {
    return await bcrypt.compare(candidatePassword, this.password);
};

// Indexes — before model creation
agentSchema.index({ stand: 1, status: 1 }); // verified agents public listing
agentSchema.index({ status: 1 });            // active agent filter in property feed
agentSchema.index({ partnerBadge: 1 });      // partner badge filter
// email already indexed via unique: true

const AgentUser = mongoose.model('AgentUser', agentSchema);

module.exports = AgentUser;