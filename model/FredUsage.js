'use strict';

const mongoose = require('mongoose');

/**
 * Tracks every unique Fred AI user across web and WhatsApp channels.
 * One document per user — upserted on each message so stats survive restarts.
 *
 * channel : 'web' | 'whatsapp'
 * key     : userId string (web signed-in), 'anon:<ip>' (web anon), or JID (whatsapp)
 */
const fredUsageSchema = new mongoose.Schema({
    channel:   { type: String, enum: ['web', 'whatsapp'], required: true },
    key:       { type: String, required: true },   // unique identifier per channel

    // Web-only fields
    userId:    { type: String, default: null },
    name:      { type: String, default: null },
    isAnon:    { type: Boolean, default: false },

    // WhatsApp-only
    jid:       { type: String, default: null },

    messages:  { type: Number, default: 0 },
    firstSeen: { type: Date,   default: Date.now },
    lastSeen:  { type: Date,   default: Date.now },
});

// Unique per channel+key combination
fredUsageSchema.index({ channel: 1, key: 1 }, { unique: true });
fredUsageSchema.index({ channel: 1, lastSeen: -1 });

const FredUsage = mongoose.model('FredUsage', fredUsageSchema);
module.exports = FredUsage;
