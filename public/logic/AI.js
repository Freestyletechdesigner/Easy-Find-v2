'use strict';

// ── State ──────────────────────────────────────────────────────────────────
let currentSessionId  = null;   // local session id (timestamp)
let currentFredSid    = null;   // server-side Fred session id (UUID)
let chatHistory = JSON.parse(localStorage.getItem('easyfind_history')) || [];
let _pendingPostDraft = null;   // draft collected by Fred for property posting
let _agentAttachFiles = [];     // files staged by the agent via the attach button
const synth = window.speechSynthesis;

// ── Nigerian male voice selector ───────────────────────────────────────────
// Priority order:
//   1. Any voice explicitly labelled Nigerian / Nigeria
//   2. Any en-NG locale voice (male preferred)
//   3. Any African English voice (en-ZA, en-GH, en-KE, en-TZ)
//   4. Male en-US/en-GB voice (David, Mark, Richard, James)
//   5. Any English male voice
//   6. First available English voice
// Voices load asynchronously, so we cache on first successful resolve.
let _fredVoice = null;

function _getNigerianVoice() {
    if (_fredVoice) return _fredVoice;

    const voices = synth.getVoices();
    if (!voices.length) return null;

    const isMale = v => /\b(male|man|david|mark|richard|james|daniel|liam|thomas|george|rishi|reed|aaron|fred|guy|brian)\b/i.test(v.name);

    // 1. Nigerian-labelled
    let pick = voices.find(v => /nigeri/i.test(v.name));
    // 2. en-NG locale — prefer male
    if (!pick) pick = voices.find(v => v.lang === 'en-NG' && isMale(v));
    if (!pick) pick = voices.find(v => v.lang === 'en-NG');
    // 3. Other African English locales — prefer male
    if (!pick) pick = voices.find(v => /^en-(ZA|GH|KE|TZ)/i.test(v.lang) && isMale(v));
    if (!pick) pick = voices.find(v => /^en-(ZA|GH|KE|TZ)/i.test(v.lang));
    // 4. Well-known male en-US / en-GB names
    if (!pick) pick = voices.find(v => /^en/.test(v.lang) && /\b(david|mark|richard|james|daniel|liam|thomas|george|rishi|reed|aaron|brian|guy)\b/i.test(v.name));
    // 5. Any English male voice
    if (!pick) pick = voices.find(v => /^en/.test(v.lang) && isMale(v));
    // 6. Any English voice
    if (!pick) pick = voices.find(v => /^en/.test(v.lang));

    _fredVoice = pick || null;
    return _fredVoice;
}

// Apply Nigerian male voice + standard settings to any utterance
function _applyFredVoice(utterance) {
    const voice = _getNigerianVoice();
    if (voice) utterance.voice = voice;
    utterance.lang = voice ? voice.lang : 'en-NG';
}

// Voices may not be ready yet — reset cache when the list loads
if (synth.onvoiceschanged !== undefined) {
    synth.onvoiceschanged = () => { _fredVoice = null; };
}

// ── Fred session helpers ───────────────────────────────────────────────────
function _newFredSid() {
    // Generate a UUID v4 without any external library
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
}

async function _clearFredSession(fredSid) {
    if (!fredSid) return;
    try {
        await fetch('/api/fred/session/clear', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ session_id: fredSid }),
        });
    } catch (_) { /* non-critical — server evicts idle sessions automatically */ }
}

// ══════════════════════════════════════════════════════════════════════════
// VISUALIZER ENGINE  (ported from voice2.html)
// ══════════════════════════════════════════════════════════════════════════
const VIZ = (() => {
    // --- shared settings ---
    const settings = {
        particleCount: 180,
        sensitivity:   1.5,
        style:         'orb',
        themeIndex:    0,
        contractStrength: 0.8
    };

    const colorThemes = [
        { name: "Cyan Indigo",  primary:[6,182,212],   secondary:[99,102,241],  accent:[236,72,153]  },
        { name: "Neon Emerald", primary:[16,185,129],  secondary:[59,130,246],  accent:[245,158,11]  },
        { name: "Cyber Gold",   primary:[245,158,11],  secondary:[239,68,68],   accent:[168,85,247]  },
        { name: "Vapor Wave",   primary:[236,72,153],  secondary:[139,92,246],  accent:[6,182,212]   },
    ];

    class DotParticle {
        constructor(index) { this.index = index; this.reset(); }
        reset() {
            this.angle       = Math.random() * Math.PI * 2;
            this.baseRadius  = 50 + Math.random() * 180;
            this.currentRadius = this.baseRadius;
            this.speed       = (Math.random() * 0.008 + 0.002) * (Math.random() > .5 ? 1 : -1);
            this.size        = Math.random() * 2.2 + 1.1;
            this.noiseX      = Math.random() * 1000;
            this.noiseY      = Math.random() * 1000;
            this.x = 0; this.y = 0;
        }
        update(audioLevel, freqValue, w, h) {
            this.angle  += this.speed * (1 + audioLevel * 1.5);
            this.noiseX += 0.005; this.noiseY += 0.005;
            const cx = w / 2, cy = h / 2;
            const contractionFactor = Math.sin(audioLevel * Math.PI) * settings.contractStrength;
            const targetRadius = Math.max(25, this.baseRadius * (1 - contractionFactor * 0.6) + (freqValue / 255) * 35);
            this.currentRadius += (targetRadius - this.currentRadius) * 0.1;
            const floatOffset = Math.sin(this.noiseX) * 12 * (1 - audioLevel * 0.5);
            this.x = cx + Math.cos(this.angle) * (this.currentRadius + floatOffset);
            this.y = cy + Math.sin(this.angle) * (this.currentRadius + floatOffset);
        }
        draw(ctx, audioLevel, freqValue) {
            const theme = colorThemes[settings.themeIndex];
            const ratio = freqValue / 255;
            const r = Math.round(theme.primary[0]*(1-ratio)+theme.accent[0]*ratio);
            const g = Math.round(theme.primary[1]*(1-ratio)+theme.accent[1]*ratio);
            const b = Math.round(theme.primary[2]*(1-ratio)+theme.accent[2]*ratio);
            const sz = this.size * (1 + ratio * 1.8);
            ctx.save();
            ctx.beginPath();
            ctx.arc(this.x, this.y, sz, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(${r},${g},${b},${0.4+ratio*0.6})`;
            ctx.shadowColor = `rgba(${r},${g},${b},${Math.min(1, audioLevel*1.5)})`;
            ctx.shadowBlur  = 8 + Math.min(1, audioLevel*1.5) * 12;
            ctx.fill(); ctx.restore();
        }
    }

    // --- one instance per canvas ---
    function createInstance(canvasEl) {
        const ctx    = canvasEl.getContext('2d');
        const dpr    = Math.min(window.devicePixelRatio || 1, 2);
        let w = 0, h = 0;
        let particles = [];
        let audioData = new Uint8Array(64);
        let smoothLevel = 0;
        let appState = 'idle';    // 'idle' | 'simulated_speech' | 'listening'
        let rafId    = null;

        function resize() {
            w = canvasEl.parentElement?.offsetWidth  || window.innerWidth;
            h = canvasEl.parentElement?.offsetHeight || window.innerHeight;
            canvasEl.width  = w * dpr;
            canvasEl.height = h * dpr;
            ctx.scale(dpr, dpr);
            particles = Array.from({ length: settings.particleCount }, (_, i) => new DotParticle(i));
        }

        function updateAudio() {
            if (appState === 'simulated_speech') {
                const t = Date.now() * 0.005;
                const wave = Math.max(0, (Math.sin(t*2)*.4+.5) * (Math.cos(t*3.7)*.3+.3) + (Math.random()*.2-.1));
                const lvl  = wave * settings.sensitivity;
                smoothLevel += (lvl - smoothLevel) * 0.15;
                for (let i = 0; i < audioData.length; i++)
                    audioData[i] = Math.min(255, (Math.sin(t + i*.2)*128+127) * smoothLevel);
            } else {
                smoothLevel += (0.04 + Math.sin(Date.now()*.002)*.02 - smoothLevel) * 0.1;
                for (let i = 0; i < audioData.length; i++) audioData[i] = 8 + Math.random()*12;
            }
        }

        function frame() {
            updateAudio();
            ctx.fillStyle = 'rgba(3,7,18,0.28)';
            ctx.fillRect(0, 0, w, h);
            const cx = w/2, cy = h/2;
            const theme = colorThemes[settings.themeIndex];

            // connections
            const maxConn = 70 + smoothLevel * 40;
            ctx.lineWidth = 0.5;
            for (let i = 0; i < particles.length; i++) {
                for (let j = i+1; j < particles.length; j+=3) {
                    const dx = particles[i].x - particles[j].x;
                    const dy = particles[i].y - particles[j].y;
                    const d  = Math.hypot(dx, dy);
                    if (d < maxConn) {
                        const a = (1-d/maxConn)*0.28*(0.3+smoothLevel);
                        ctx.strokeStyle = `rgba(${theme.secondary[0]},${theme.secondary[1]},${theme.secondary[2]},${a})`;
                        ctx.beginPath(); ctx.moveTo(particles[i].x, particles[i].y);
                        ctx.lineTo(particles[j].x, particles[j].y); ctx.stroke();
                    }
                }
            }
            // core glow
            if (smoothLevel > 0.07) {
                const cr = Math.max(8, 35*smoothLevel);
                const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, cr*2.5);
                grad.addColorStop(0, `rgba(${theme.primary[0]},${theme.primary[1]},${theme.primary[2]},${smoothLevel*.38})`);
                grad.addColorStop(0.5, `rgba(${theme.secondary[0]},${theme.secondary[1]},${theme.secondary[2]},${smoothLevel*.14})`);
                grad.addColorStop(1, 'transparent');
                ctx.save(); ctx.fillStyle = grad;
                ctx.beginPath(); ctx.arc(cx, cy, cr*2.5, 0, Math.PI*2); ctx.fill(); ctx.restore();
            }
            // particles
            for (let i = 0; i < particles.length; i++) {
                const fv = audioData[i % audioData.length] || 0;
                particles[i].update(smoothLevel, fv, w, h);
                particles[i].draw(ctx, smoothLevel, fv);
            }
            rafId = requestAnimationFrame(frame);
        }

        function start(state) {
            appState = state;
            if (!rafId) { resize(); frame(); }
        }
        function stop()  { appState = 'idle'; }
        function destroy() { if (rafId) { cancelAnimationFrame(rafId); rafId = null; } }

        window.addEventListener('resize', () => { if (rafId) resize(); });

        return { start, stop, destroy };
    }

    // lazily initialised instances
    let micViz = null, aiViz = null;

    function getMicViz()  { if (!micViz) micViz = createInstance(document.getElementById('visualizerCanvas'));   return micViz; }
    function getAiViz()   { if (!aiViz)  aiViz  = createInstance(document.getElementById('aiVisualizerCanvas')); return aiViz; }

    return { getMicViz, getAiViz };
})();


// ── Google One-Tap / Login modal ───────────────────────────────────────────
let currentUser = null; // { name, email, profilePicture } once logged in

async function checkSession() {
    try {
        // Check agent session first — agents use their agent account on this page
        const agentRes  = await fetch('/api/fred/agent-session');
        const agentData = await agentRes.json();

        if (agentData.loggedIn && agentData.type === 'agent') {
            // Agent is logged in — use their agent identity, no Google sign-in needed
            currentUser = {
                name:           agentData.name,
                email:          agentData.email,
                profilePicture: agentData.profilePicture || null,
                isAgent:        true,
                sessionType:    agentData.sessionType || 'agent',  // 'agent' or 'user'
            };
            renderUserProfile();
            return;
        }

        // Fall back to regular user session check
        const res  = await fetch('/api/user/session');
        const data = await res.json();
        if (data.loggedIn) {
            const profileRes  = await fetch('/api/user/profile');
            const profileData = await profileRes.json();
            if (profileData.success !== false) {
                currentUser = profileData;
                renderUserProfile();
            }
        } else {
            showLoginPrompt();
            // Clear any history stored from a previous anonymous session
            chatHistory = [];
            localStorage.removeItem('easyfind_history');
            localStorage.removeItem('easyfind_active_session');
            // Show login modal automatically on first visit (not logged in)
            const hasVisited = localStorage.getItem('easyfind_ai_visited');
            if (!hasVisited) {
                localStorage.setItem('easyfind_ai_visited', '1');
                // Small delay so the page finishes rendering before the modal appears
                setTimeout(openLoginModal, 800);
            }
        }
    } catch (_) {
        showLoginPrompt();
    }
}

function renderUserProfile() {
    const profile = document.querySelector('.user-profile');
    if (!profile) return;
    if (currentUser?.profilePicture) {
        profile.innerHTML = `<img src="${currentUser.profilePicture}" alt="profile" style="width:100%;height:100%;object-fit:cover;border-radius:50%;">`;
    } else {
        const initial = (currentUser?.name || 'U')[0].toUpperCase();
        profile.textContent = initial;
    }
    profile.style.cursor = 'pointer';
    // Agents go to their dashboard; users go to user profile
    profile.onclick = () => {
        window.location.href = currentUser?.isAgent ? '/agent-loged' : '/user-profile';
    };

    // Update sidebar name + show logout
    const nameEl   = document.getElementById('sidebarUserName');
    const logoutEl = document.getElementById('sidebarLogoutBtn');
    const label    = currentUser?.isAgent ? `${currentUser.name} (Agent)` : (currentUser?.name || 'User');
    if (nameEl)   nameEl.textContent = label;
    if (logoutEl) logoutEl.style.display = 'flex';

    // Show attach button only for agents
    const attachBtn = document.getElementById('agentAttachBtn');
    if (attachBtn) attachBtn.style.display = currentUser?.isAgent ? 'flex' : 'none';
}

function showLoginPrompt() {
    const profile = document.querySelector('.user-profile');
    if (profile) {
        profile.innerHTML = '<i class="fa-solid fa-user" style="font-size:15px;"></i>';
        profile.style.cursor = 'pointer';
        profile.title = 'Sign in';
        profile.onclick = openLoginModal;
    }
    const nameEl   = document.getElementById('sidebarUserName');
    const logoutEl = document.getElementById('sidebarLogoutBtn');
    if (nameEl)   nameEl.textContent = 'Login';
    if (logoutEl) logoutEl.style.display = 'none';
}

function openLoginModal() {
    document.getElementById('loginModal').style.display = 'flex';
}

function closeLoginModal() {
    document.getElementById('loginModal').style.display = 'none';
}

function handleModalBackdropClick(e) {
    if (e.target === document.getElementById('loginModal')) closeLoginModal();
}

// Called by GIS g_id_signin button on all devices
let _googleLoginInFlight = false;
async function handleGoogleLogin(response) {
    if (_googleLoginInFlight) return;
    _googleLoginInFlight = true;
    try {
        const res  = await fetch('/api/signup', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ googleToken: response.credential })
        });
        const data = await res.json();
        if (data.success) {
            currentUser = data.user;
            closeLoginModal();
            location.reload();
        } else {
            _showLoginError(data.message || 'Sign-in failed. Please try again.');
        }
    } catch (_) {
        _showLoginError('Network error. Please try again.');
    } finally {
        setTimeout(() => { _googleLoginInFlight = false; }, 3000);
    }
}

// Triggered by the "Continue with Google" button.
// Uses initTokenClient — always opens a popup, works on all devices.
// Sends the ID token (same as handleGoogleLogin) so both paths hit /api/signup.
function triggerGoogleSignIn() {
    if (_googleLoginInFlight) return;

    // Check GIS library is loaded — on slow mobile connections it may not be yet
    if (typeof google === 'undefined' || !google?.accounts?.oauth2) {
        _showLoginError('Google Sign-In is loading. Please try again in a moment.');
        // Auto-retry once after 1.5s
        setTimeout(() => {
            if (typeof google !== 'undefined' && google?.accounts?.oauth2) {
                triggerGoogleSignIn();
            } else {
                _showLoginError('Google Sign-In unavailable. Please use Email login.');
                switchLoginTab('email');
            }
        }, 1500);
        return;
    }

    const clientId = document.getElementById('g_id_onload')?.dataset?.client_id;
    if (!clientId || clientId === 'YOUR_GOOGLE_CLIENT_ID') {
        _showLoginError('Google Sign-In is unavailable. Please use Email login instead.');
        switchLoginTab('email');
        return;
    }

    _googleLoginInFlight = true;
    const btn = document.getElementById('gsiBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Connecting to Google…'; }

    const _resetBtn = () => {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg"><path d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.874 2.684-6.615z" fill="#4285F4"/><path d="M9 18c2.43 0 4.467-.806 5.956-2.184l-2.908-2.258c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z" fill="#34A853"/><path d="M3.964 10.707A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.707V4.961H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.039l3.007-2.332z" fill="#FBBC05"/><path d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.961L3.964 6.293C4.672 4.166 6.656 3.58 9 3.58z" fill="#EA4335"/></svg> Continue with Google`;
        }
    };

    try {
        const tokenClient = google.accounts.oauth2.initTokenClient({
            client_id: clientId,
            scope:     'openid email profile',
            callback:  async (tokenResponse) => {
                if (tokenResponse.error) {
                    _showLoginError('Google sign-in was cancelled.');
                    _googleLoginInFlight = false;
                    _resetBtn();
                    return;
                }
                try {
                    // Prefer id_token when openid scope returns it
                    const idToken = tokenResponse.id_token;
                    if (idToken) {
                        const res  = await fetch('/api/signup', {
                            method:  'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body:    JSON.stringify({ googleToken: idToken })
                        });
                        const data = await res.json();
                        if (data.success) {
                            currentUser = data.user;
                            closeLoginModal();
                            location.reload();
                            return;
                        }
                        _showLoginError(data.message || 'Sign-in failed. Please try again.');
                        return;
                    }

                    // Fallback: access token + userinfo
                    const infoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                        headers: { Authorization: `Bearer ${tokenResponse.access_token}` }
                    });
                    const userInfo = await infoRes.json();
                    if (!userInfo.sub) throw new Error('No user info');

                    const res  = await fetch('/api/signup/google-userinfo', {
                        method:  'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body:    JSON.stringify({ accessToken: tokenResponse.access_token, userInfo })
                    });
                    const data = await res.json();
                    if (data.success) {
                        currentUser = data.user;
                        closeLoginModal();
                        location.reload();
                    } else {
                        _showLoginError(data.message || 'Sign-in failed. Please try again.');
                    }
                } catch (e) {
                    console.error('Google sign-in error:', e);
                    _showLoginError('Sign-in failed. Please try again.');
                } finally {
                    _googleLoginInFlight = false;
                    _resetBtn();
                }
            },
        });
        tokenClient.requestAccessToken({ prompt: 'select_account' });
    } catch (e) {
        _showLoginError('Google Sign-In unavailable. Please use Email login instead.');
        _googleLoginInFlight = false;
        _resetBtn();
        switchLoginTab('email');
    }
}

// ── Login tab switcher ─────────────────────────────────────────────────────
function switchLoginTab(tab) {
    document.getElementById('loginPaneGoogle').style.display = tab === 'google' ? '' : 'none';
    document.getElementById('loginPaneEmail').style.display  = tab === 'email'  ? '' : 'none';
    document.getElementById('tabGoogle').classList.toggle('active', tab === 'google');
    document.getElementById('tabEmail').classList.toggle('active',  tab === 'email');
    _showLoginError('');
}

// ── Email name preview ─────────────────────────────────────────────────────
// Derives a display name from the email prefix as the user types
function previewNameFromEmail() {
    const email = (document.getElementById('loginEmail')?.value || '').trim();
    const nameInput  = document.getElementById('loginNamePreview');
    const nameGroup  = document.getElementById('namePreviewGroup');
    if (!nameInput || !nameGroup) return;

    if (email.includes('@')) {
        const prefix = email.split('@')[0];
        // Convert "john.doe123" → "John Doe" / "johndoe" → "Johndoe"
        const derived = prefix
            .replace(/[._\-\+]/g, ' ')
            .replace(/\d+/g, '')
            .trim()
            .split(' ')
            .filter(w => w.length > 0)
            .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
            .join(' ') || prefix;
        nameInput.value      = derived;
        nameGroup.style.display = '';
    } else {
        nameInput.value      = '';
        nameGroup.style.display = 'none';
    }
}

// ── Password visibility toggle ─────────────────────────────────────────────
function togglePasswordView() {
    const pw  = document.getElementById('loginPassword');
    const ico = document.getElementById('pwEyeIcon');
    if (!pw) return;
    const show = pw.type === 'password';
    pw.type    = show ? 'text' : 'password';
    if (ico) { ico.className = show ? 'fa-regular fa-eye-slash' : 'fa-regular fa-eye'; }
}

// ── Email / password login ─────────────────────────────────────────────────
async function submitEmailLogin() {
    const email    = (document.getElementById('loginEmail')?.value    || '').trim();
    const password = (document.getElementById('loginPassword')?.value || '').trim();
    const namePreview = (document.getElementById('loginNamePreview')?.value || '').trim();

    if (!email)    return _showLoginError('Please enter your email address.');
    if (!password) return _showLoginError('Please enter your password.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
                   return _showLoginError('Please enter a valid email address.');

    const btn     = document.getElementById('emailLoginBtn');
    const btnText = document.getElementById('emailLoginBtnText');
    const spinner = document.getElementById('emailLoginSpinner');
    if (btn) btn.disabled = true;
    if (btnText) btnText.style.display = 'none';
    if (spinner) spinner.style.display = '';

    try {
        const res  = await fetch('/api/login/email', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ email, password, nameHint: namePreview })
        });
        const data = await res.json();
        if (data.success) {
            currentUser = data.user;
            closeLoginModal();
            location.reload();
        } else {
            _showLoginError(data.message || 'Login failed. Please try again.');
        }
    } catch (_) {
        _showLoginError('Network error. Please try again.');
    } finally {
        if (btn)     btn.disabled = false;
        if (btnText) btnText.style.display = '';
        if (spinner) spinner.style.display = 'none';
    }
}

function _showLoginError(msg) {
    const errEl = document.getElementById('loginErrorMsg');
    if (!errEl) return;
    if (!msg) { errEl.style.display = 'none'; errEl.textContent = ''; return; }
    errEl.textContent   = msg;
    errEl.style.display = 'block';
    if (msg) setTimeout(() => { errEl.style.display = 'none'; errEl.textContent = ''; }, 5000);
}

async function logout() {
    // Use sessionType to pick the right logout endpoint:
    // - 'agent'  → logged in via /login-agent → destroy agent session
    // - 'user'   → logged in via Google/email but email matches agent account → destroy user session
    const endpoint = (currentUser?.sessionType === 'agent') ? '/api/agent/logout' : '/api/logout';
    await fetch(endpoint, { method: 'POST' });
    currentUser = null;
    showLoginPrompt();
}

// ── Sidebar ────────────────────────────────────────────────────────────────
function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    sidebar.classList.toggle('active');
    overlay.style.display = sidebar.classList.contains('active') ? 'block' : 'none';
    if (sidebar.classList.contains('active')) renderHistory();
}

function renderHistory() {
    const list = document.getElementById('historyList');
    list.innerHTML = '';
    chatHistory.slice().reverse().forEach(session => {
        const item = document.createElement('div');
        item.className = 'history-item';
        // Use data-id attribute instead of inline onclick string to avoid
        // large timestamp numbers being misparsed in inline handlers
        item.innerHTML = `<span class="history-title" data-id="${session.id}">${session.title}</span><i class="fa-solid fa-trash-can delete-item-btn" data-id="${session.id}"></i>`;
        list.appendChild(item);
    });

    // Attach listeners cleanly after rendering
    list.querySelectorAll('.history-title').forEach(el => {
        el.addEventListener('click', () => loadSession(Number(el.dataset.id)));
    });
    list.querySelectorAll('.delete-item-btn').forEach(el => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteSession(Number(el.dataset.id));
        });
    });
}

function startNewChat() {
    // Tell Fred to wipe the old server-side session before we abandon it
    _clearFredSession(currentFredSid);

    currentSessionId = null;
    currentFredSid   = _newFredSid();   // fresh server session for the new chat
    localStorage.removeItem('easyfind_active_session');
    document.getElementById('messagesWrapper').innerHTML = '';
    document.getElementById('heroContainer').style.display = 'flex';
    document.getElementById('chatContainer').style.display = 'none';
    // Close sidebar
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    sidebar.classList.remove('active');
    overlay.style.display = 'none';
}

function loadSession(id) {
    const session = chatHistory.find(s => s.id === id);
    if (!session) return;
    currentSessionId = id;
    currentFredSid   = session.fredSessionId || _newFredSid();
    // Ensure it's persisted in case it was missing
    if (!session.fredSessionId) {
        session.fredSessionId = currentFredSid;
        localStorage.setItem('easyfind_history', JSON.stringify(chatHistory));
    }
    // Persist the active session so it survives a page refresh
    localStorage.setItem('easyfind_active_session', String(id));
    document.getElementById('heroContainer').style.display = 'none';
    document.getElementById('chatContainer').style.display = 'flex';
    const wrapper = document.getElementById('messagesWrapper');
    wrapper.innerHTML = '';
    session.messages.forEach(msg => appendMessageUI(msg.role, msg.content));
    // Close sidebar after loading
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');
    sidebar.classList.remove('active');
    overlay.style.display = 'none';
    // Scroll to bottom
    const chatContainer = document.getElementById('chatContainer');
    chatContainer.scrollTop = chatContainer.scrollHeight;
}

function deleteSession(id) {
    chatHistory = chatHistory.filter(s => s.id !== id);
    localStorage.setItem('easyfind_history', JSON.stringify(chatHistory));
    if (currentSessionId === id) {
        localStorage.removeItem('easyfind_active_session');
        startNewChat();
        return; // startNewChat already re-renders
    }
    renderHistory();
}

function clearAllHistory() {
    if (confirm('Delete all history?')) {
        chatHistory = [];
        localStorage.removeItem('easyfind_history');
        startNewChat();
        renderHistory();
    }
}

function saveToLocalStorage(role, content) {
    // Don't persist history for unauthenticated users — history is only kept
    // in the in-memory chatHistory array for the current page session.
    // Once they sign in, subsequent messages will be saved normally.
    if (!currentUser) return;

    if (!currentSessionId) {
        currentSessionId = Date.now();
        // If no Fred session was assigned yet (e.g. page just loaded), create one now
        if (!currentFredSid) currentFredSid = _newFredSid();
        chatHistory.push({
            id:            currentSessionId,
            fredSessionId: currentFredSid,
            title:         content.substring(0, 30) + '...',
            messages:      [],
        });
        localStorage.setItem('easyfind_active_session', String(currentSessionId));
    }
    const session = chatHistory.find(s => s.id === currentSessionId);
    if (!session) return;
    session.messages.push({ role, content });
    localStorage.setItem('easyfind_history', JSON.stringify(chatHistory));
}

// ── Typing animation ───────────────────────────────────────────────────────
const typingText   = document.getElementById('typing-text');
const searchQueries = ['Searching for 3 bedroom flat...', 'Find a lodge under 150k...', 'Looking for duplexes...'];
let qIdx = 0, cIdx = 0, isDel = false;

function typeEffect() {
    const q = searchQueries[qIdx];
    typingText.textContent = isDel ? q.substring(0, cIdx--) : q.substring(0, cIdx++);
    let speed = isDel ? 50 : 100;
    if (!isDel && cIdx > q.length)  { isDel = true;  speed = 2000; }
    else if (isDel && cIdx < 0)     { isDel = false; qIdx = (qIdx + 1) % searchQueries.length; speed = 500; }
    setTimeout(typeEffect, speed);
}

window.onload = () => {
    // Initialise a Fred session id for the page load (may be replaced by loadSession)
    currentFredSid = _newFredSid();

    typeEffect();
    checkSession().then(() => {
        // After session is resolved, identify this connection to the server
        _connectPresenceWS();
    });

    // Restore the last active chat session after a page refresh
    const savedSessionId = localStorage.getItem('easyfind_active_session');
    if (savedSessionId) {
        const id = Number(savedSessionId);
        const session = chatHistory.find(s => s.id === id);
        if (session) {
            setTimeout(() => loadSession(id), 100);
        } else {
            localStorage.removeItem('easyfind_active_session');
        }
    }

    // ── Check for a pending Fred reply after refresh/disconnect ──────────
    const pendingSid = localStorage.getItem('easyfind_pending_sid');
    if (pendingSid) {
        localStorage.removeItem('easyfind_pending_sid');
        fetch(`/api/fred/pending?session_id=${encodeURIComponent(pendingSid)}`)
            .then(r => r.json())
            .then(data => {
                if (data.found && data.reply) {
                    // Ensure chat is visible
                    if (heroContainer) heroContainer.style.display = 'none';
                    if (chatContainer) chatContainer.style.display = 'flex';
                    appendMessageUI('bot', data.reply);
                    saveToLocalStorage('bot', data.reply);
                }
            })
            .catch(() => {});
    }
};

// ── Voice conversation state ───────────────────────────────────────────────
let isListening      = false;
let voiceModeActive  = false;   // true while the continuous voice loop is running
let pendingTranscript = '';

// ── Status phrases ─────────────────────────────────────────────────────────
// Maps the emoji-prefixed labels Fred sends to:
//   text  — clean text shown in the pill (no emoji)
//   voice — what Fred says aloud in voice mode (conversational fillers)
const _VOICE_STATUS = {
    '🧠 Reading your message…':                                { text: 'Reading your message…',             voice: 'Hmm, let me understand that…'                    },
    '🔍 Figuring out what you need…':                          { text: 'Figuring out what you need…',       voice: 'Hmm, let me think about that…'                   },
    '🏠 Searching EasyFind listings…':                         { text: 'Searching EasyFind listings…',      voice: 'Let me search for that…'                         },
    '🌐 Nothing found locally — searching the web…':           { text: 'Searching the web for properties…', voice: 'Hmm, nothing in my database — let me check online…' },
    '⏳ Still searching, just a moment…':                      { text: 'Still searching, just a moment…',   voice: 'Hmm, still looking — wait a moment…'             },
    '📄 Reading property pages…':                              { text: 'Reading property pages…',           voice: 'Let me read through the listings for you…'       },
    '📖 Looking up EasyFind information…':                     { text: 'Looking up EasyFind info…',         voice: 'Let me check that for you…'                      },
    '🌐 Checking the web for more info…':                      { text: 'Checking the web…',                 voice: 'Let me look that up online…'                     },
    '🌐 Looking that up online…':                              { text: 'Looking that up online…',           voice: 'Let me search online real quick…'                },
    '💭 Thinking…':                                            { text: 'Thinking…',                         voice: 'Hmm, give me a second…'                          },
    '✅ Checking answer quality…':                             { text: 'Checking the answer…',              voice: null },
    '🔄 Improving answer…':                                    { text: 'Refining the answer…',              voice: null },
    '👥 Looking up EasyFind agents…':                          { text: 'Looking up agents…',                voice: 'Let me check our agents for you…' },
    '📝 Collecting property details…':                         { text: 'Collecting property details…',       voice: 'Let me help you list that property…' },
};

// Tracks the last voice filler spoken so we never repeat the same one twice in a row
let _lastVoiceFiller = '';

function _speakStatusFiller(rawStatus) {
    if (!voiceModeActive || !synth) return;
    const entry = _VOICE_STATUS[rawStatus];
    if (!entry || !entry.voice) return;
    // Don't repeat the same filler back-to-back
    if (entry.voice === _lastVoiceFiller) return;
    _lastVoiceFiller = entry.voice;

    synth.cancel();   // cut off any prior speech
    const u = new SpeechSynthesisUtterance(entry.voice);
    u.rate = 1.05;
    _applyFredVoice(u);
    synth.speak(u);
}

// ── Status pill text lookup ────────────────────────────────────────────────
// Maps the exact strings Fred sends (from Python _STATUS) to clean display text.
// Falls back to stripping leading emoji if not found.
const _STATUS_TEXT = {
    '🧠 Reading your message…':                            'Reading your message…',
    '🔍 Figuring out what you need…':                      'Figuring out what you need…',
    '🏠 Searching EasyFind listings…':                     'Searching EasyFind listings…',
    '🌐 Nothing found locally — searching the web…':       'Searching the web for properties…',
    '⏳ Still searching, just a moment…':                  'Still searching, just a moment…',
    '📄 Reading property pages…':                          'Reading property pages…',
    '📖 Looking up EasyFind information…':                 'Looking up EasyFind info…',
    '🌐 Checking the web for more info…':                  'Checking the web…',
    '🌐 Looking that up online…':                          'Looking that up online…',
    '💭 Thinking…':                                        'Thinking…',
    '✅ Checking answer quality…':                         'Checking the answer…',
    '🔄 Improving answer…':                                'Refining the answer…',
    '👥 Looking up EasyFind agents…':                      'Looking up agents…',
    '📝 Collecting property details…':                     'Collecting property details…',
};

function _statusPillText(rawStatus) {
    return _STATUS_TEXT[rawStatus] || rawStatus.replace(/^[\p{Emoji}\s]+/u, '').trim() || rawStatus;
}

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition;

// ── helpers to update the unified overlay UI ───────────────────────────────
function _setVoiceStatus(label, dotColor, micActive) {
    document.getElementById('vizStatusText').textContent = label;
    document.getElementById('vizStatusDot').style.background = dotColor;
    document.getElementById('interimText').textContent = label === 'Fred is speaking...'
        ? (pendingTranscript || '...')
        : label;

    const ring = document.getElementById('voiceMicRing');
    if (ring) ring.classList.toggle('speaking', !micActive);
}

// ── Build the recognition object ───────────────────────────────────────────
function _buildRecognition() {
    if (!SpeechRecognition) return;
    recognition = new SpeechRecognition();
    recognition.continuous      = false;   // one utterance per cycle
    recognition.interimResults  = true;

    recognition.onstart = () => {
        isListening = true;
        _setVoiceStatus('Listening...', '#10b981', true);
        VIZ.getMicViz().start('idle');
    };

    recognition.onresult = (e) => {
        let interim = '', final = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
            if (e.results[i].isFinal) final  += e.results[i][0].transcript;
            else                      interim += e.results[i][0].transcript;
        }
        document.getElementById('interimText').textContent = final || interim || 'Listening...';
        if (final) pendingTranscript = final.trim();
    };

    recognition.onend = () => {
        isListening = false;
        if (!voiceModeActive) return;   // user already cancelled

        if (pendingTranscript) {
            const text = pendingTranscript;
            pendingTranscript = '';
            _voiceHandleUserTurn(text);
        } else {
            // nothing heard → listen again
            _startListeningCycle();
        }
    };

    recognition.onerror = (e) => {
        isListening = false;
        if (!voiceModeActive) return;
        // ignore no-speech; anything else → retry
        setTimeout(_startListeningCycle, 600);
    };
}

// ── Start one listen cycle ─────────────────────────────────────────────────
function _startListeningCycle() {
    if (!voiceModeActive) return;
    pendingTranscript = '';
    try {
        recognition.start();
    } catch (_) {
        // recognition may still be running from a prior cycle; abort & retry
        recognition.abort();
        setTimeout(_startListeningCycle, 300);
    }
}

// ── Handle what the user said, get AI reply, speak it, then loop ───────────
async function _voiceHandleUserTurn(text) {
    if (!voiceModeActive) return;

    // Show the user turn in chat
    if (heroContainer.style.display !== 'none') {
        heroContainer.style.display = 'none';
        chatContainer.style.display = 'flex';
    }
    appendMessageUI('user', text);
    saveToLocalStorage('user', text);

    // Initial overlay state
    _setVoiceStatus('Thinking...', '#f59e0b', false);
    document.getElementById('interimText').textContent = 'Hmm, let me think about that…';
    // Speak the very first filler immediately so there's no dead silence
    if (synth) {
        synth.cancel();
        const opener = new SpeechSynthesisUtterance('Hmm, let me check that for you.');
        opener.rate = 1.05;
        _applyFredVoice(opener);
        synth.speak(opener);
    }

    try {
        const abortCtrl = new AbortController();
        const res = await fetch('/api/fred/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                user_message: text,
                chat_history: _buildChatHistory(),
                session_id:   currentFredSid || undefined,
                is_agent:     !!(currentUser?.isAgent),
            }),
            signal: abortCtrl.signal,
        });

        if (!voiceModeActive) { abortCtrl.abort(); return; }

        // ── Read the SSE stream to collect status events + final reply ────
        const reader  = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer    = '';
        let fullReply = '';

        outer: while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!voiceModeActive) { reader.cancel(); return; }

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const jsonStr = trimmed.slice(5).trim();
                if (jsonStr === '[DONE]') break outer;
                try {
                    const chunk = JSON.parse(jsonStr);

                    if (chunk.status) {
                        // Update overlay label and speak the voice filler
                        const pillText = _statusPillText(chunk.status);
                        _setVoiceStatus(pillText, '#f59e0b', false);
                        document.getElementById('interimText').textContent = pillText;
                        _speakStatusFiller(chunk.status);   // speaks "Hmm, still looking…" etc.

                    } else if (chunk.token) {
                        fullReply += chunk.token;

                    } else if (chunk.reply) {
                        fullReply = chunk.reply;

                    } else if (chunk.done) {
                        break outer;

                    } else if (chunk.error) {
                        break outer;
                    }
                } catch (_) { /* partial chunk */ }
            }
        }

        if (!voiceModeActive) return;

        if (fullReply) {
            appendMessageUI('bot', fullReply);
            saveToLocalStorage('bot', fullReply);
            _voiceSpeakReply(fullReply);
        } else {
            appendMessageUI('bot', '⚠️ Fred didn\'t send a reply. Please try again.');
            _startListeningCycle();
        }

    } catch (err) {
        if (!voiceModeActive) return;
        console.error('[AI.js voice] Fred fetch error:', err);
        appendMessageUI('bot', '⚠️ Could not reach Fred. Check the AI engine and try again.');
        _startListeningCycle();
    }
}

// ── Speak the AI reply, then loop back to listening ───────────────────────
function _voiceSpeakReply(text) {
    if (!voiceModeActive) return;
    if (!synth) { _startListeningCycle(); return; }

    _setVoiceStatus('Fred is speaking...', '#06b6d4', false);
    document.getElementById('interimText').textContent = text;

    VIZ.getMicViz().start('simulated_speech');

    const utterance      = new SpeechSynthesisUtterance(text);
    utterance.rate       = 1;
    _applyFredVoice(utterance);
    utterance.onend      = () => {
        if (!voiceModeActive) return;
        VIZ.getMicViz().stop();
        // slight pause before listening again
        setTimeout(_startListeningCycle, 400);
    };
    utterance.onerror    = () => {
        if (!voiceModeActive) return;
        VIZ.getMicViz().stop();
        setTimeout(_startListeningCycle, 400);
    };
    synth.speak(utterance);
}

// ── Public: start the full voice conversation ─────────────────────────────
function startVoiceMode() {
    if (!SpeechRecognition) return alert('Voice input is not supported in this browser.');
    if (voiceModeActive)    return;

    voiceModeActive = true;
    pendingTranscript = '';

    // Show the unified voice overlay, hide text input
    document.getElementById('voiceOverlay').style.display     = 'flex';
    document.getElementById('mainInputContainer').style.display = 'none';

    _buildRecognition();
    _startListeningCycle();
}

// ── Public: cancel voice mode, return to text UI ──────────────────────────
function cancelVoiceMode() {
    voiceModeActive  = false;
    isListening      = false;
    _lastVoiceFiller = '';   // reset so fillers play fresh next session

    // Stop recognition & speech
    try { recognition && recognition.abort(); } catch (_) {}
    synth && synth.cancel();

    VIZ.getMicViz().stop();

    // Hide overlays, restore text input
    document.getElementById('voiceOverlay').style.display      = 'none';
    document.getElementById('aiSpeakingOverlay').style.display = 'none';
    document.getElementById('mainInputContainer').style.display = 'flex';
    document.getElementById('stopAiBtn').style.display          = 'none';
}

// ── Kept for backward compat (mic button onclick) ─────────────────────────
function toggleVoiceRecognition() {
    if (voiceModeActive) cancelVoiceMode();
    else                 startVoiceMode();
}

// ── AI voice reply (text-chat path — plays then returns to text UI) ────────
function speakAiText(text) {
    // Only called when NOT in voice mode (normal text chat)
    if (voiceModeActive) return;
    if (!synth) return;

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate  = 1;
    _applyFredVoice(utterance);
    utterance.onstart = () => {
        document.getElementById('aiSpeakingOverlay').style.display = 'flex';
        document.getElementById('aiSpeakingText').textContent      = text;
        document.getElementById('mainInputContainer').style.display = 'none';
        document.getElementById('stopAiBtn').style.display          = 'flex';
        document.getElementById('aiVizStatusText').textContent      = 'Fred is speaking...';
        VIZ.getAiViz().start('simulated_speech');
    };
    utterance.onend = stopAiVoice;
    synth.speak(utterance);
}

function stopAiVoice() {
    synth && synth.cancel();
    document.getElementById('aiSpeakingOverlay').style.display  = 'none';
    document.getElementById('mainInputContainer').style.display  = 'flex';
    document.getElementById('stopAiBtn').style.display           = 'none';
    VIZ.getAiViz().stop();
}

// ── Chat UI ────────────────────────────────────────────────────────────────
const heroContainer    = document.getElementById('heroContainer');
const chatContainer    = document.getElementById('chatContainer');
const messagesWrapper  = document.getElementById('messagesWrapper');
const userInput        = document.getElementById('userInput');
const micBtn           = document.getElementById('micBtn');
const sendBtn          = document.getElementById('sendBtn');

function toggleButtons() {
    const hasText = userInput.value.trim().length > 0;
    micBtn.style.display  = hasText ? 'none' : 'flex';
    sendBtn.style.display = hasText ? 'flex'  : 'none';
}

// Opera's built-in AI / Flow features can swallow the inline oninput event.
// Attaching via addEventListener with multiple event types ensures the button
// swap fires in Opera, Samsung Internet, and other non-Chrome browsers too.
['input', 'keydown', 'keyup', 'paste', 'cut'].forEach(evt =>
    userInput.addEventListener(evt, () => { toggleButtons(); autoGrow(userInput); })
);

function appendMessageUI(role, text) {
    const row = document.createElement('div');
    row.className = `chat-row ${role}`;
    const formattedText = role === 'bot' ? _formatBotReply(text) : text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    let html = `<div class="message-content">${formattedText}</div><div class="message-actions"><i class="fa-regular fa-copy action-icon-small" title="Copy" onclick="copyToClipboard(this)"></i>`;
    if (role === 'bot') html += `<i class="fa-solid fa-share-nodes action-icon-small" onclick="shareResponse(this)"></i><i class="fa-solid fa-rotate-right action-icon-small" onclick="retryLastResponse(this)"></i>`;
    html += '</div>';
    row.innerHTML = html;
    messagesWrapper.appendChild(row);
    chatContainer.scrollTop = chatContainer.scrollHeight;
}

function copyToClipboard(icon) {
    // Get the raw stored text (not innerHTML) to avoid copying button labels
    const row = icon.closest('.chat-row');
    const session = chatHistory.find(s => s.id === currentSessionId);
    let text = '';
    if (session) {
        // Find which message index this row corresponds to
        const allBotRows = [...messagesWrapper.querySelectorAll('.chat-row.bot')];
        const rowIndex   = allBotRows.indexOf(row);
        const botMessages = session.messages.filter(m => m.role === 'bot');
        if (rowIndex >= 0 && botMessages[rowIndex]) {
            text = botMessages[rowIndex].content;
        }
    }
    if (!text) text = row.querySelector('.message-content').textContent;
    navigator.clipboard.writeText(text).then(() => {
        const orig = icon.className;
        icon.className = 'fa-solid fa-check action-icon-small';
        setTimeout(() => icon.className = orig, 2000);
    });
}

function shareResponse(icon) {
    const text = icon.closest('.chat-row').querySelector('.message-content').textContent;
    if (navigator.share) navigator.share({ text });
}

function retryLastResponse(icon) {
    const botRow = icon.closest('.chat-row');
    const session = chatHistory.find(s => s.id === currentSessionId);
    const userMessages = session.messages.filter(m => m.role === 'user');
    const lastUserText = userMessages[userMessages.length - 1].content;
    botRow.remove();
    showThinkingAndReply(lastUserText);
}

function sendMessage() {
    const text = userInput.value.trim();
    if (!text) return;
    if (_streamReader || _streamAbort) return;
    if (heroContainer.style.display !== 'none') {
        heroContainer.style.display = 'none';
        chatContainer.style.display = 'flex';
    }
    appendMessageUI('user', text);
    saveToLocalStorage('user', text);
    userInput.value = '';
    // Reset textarea height back to single line
    userInput.style.height = 'auto';
    userInput.style.overflowY = 'hidden';
    toggleButtons();
    showThinkingAndReply(text);
}

// ── Build chat_history array from the current session for Fred ─────────────
// NOTE: When currentFredSid is set (normal flow), Fred manages history
// server-side and this array is NOT sent. It's kept only as a fallback
// for environments where the session store is unavailable.
function _buildChatHistory() {
    if (currentFredSid) return [];   // server handles it — don't send redundant history
    if (!currentSessionId) return [];
    const session = chatHistory.find(s => s.id === currentSessionId);
    if (!session) return [];
    // Send last 6 messages (3 turns) so Fred has context without overloading
    return session.messages.slice(-6).map(m => ({ role: m.role === 'bot' ? 'assistant' : m.role, content: m.content }));
}

// ── WebSocket connection to Fred ───────────────────────────────────────────
let _ws = null;
let _wsReady = false;
let _wsQueue = [];   // messages queued while WS is connecting

function _connectWS() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    _ws = new WebSocket(`${proto}//${location.host}`);

    _ws.onopen = () => {
        _wsReady = true;
        // Send any queued messages
        _wsQueue.forEach(m => _ws.send(m));
        _wsQueue = [];
    };

    _ws.onclose = () => {
        _wsReady = false;
        // Auto-reconnect after 2 seconds
        setTimeout(_connectWS, 2000);
    };

    _ws.onerror = () => {
        _ws.close();
    };

    // Incoming messages from Fred are handled per-request via _wsHandlers
    _ws.onmessage = (event) => {
        try {
            const msg = JSON.parse(event.data);
            if (msg.type && msg.type.startsWith('fred_') && _wsCurrentHandler) {
                _wsCurrentHandler(msg);
            }
        } catch (_) {}
    };
}

let _wsCurrentHandler = null;
_connectWS();

// ── Streaming state ────────────────────────────────────────────────────────
let _streamReader   = null;   // active ReadableStream reader
let _streamAbort    = null;   // AbortController for the fetch

function _setStreaming(on) {
    const inputBox   = document.getElementById('inputBox');
    const stopWrapper = document.getElementById('stopStreamWrapper');
    const input      = document.getElementById('userInput');
    if (on) {
        inputBox.classList.add('disabled');
        input.setAttribute('disabled', true);
        stopWrapper.style.display = 'flex';
    } else {
        inputBox.classList.remove('disabled');
        input.removeAttribute('disabled');
        stopWrapper.style.display = 'none';
        _streamReader = null;
        _streamAbort  = null;
    }
}

function stopStreaming() {
    try { _streamReader?.cancel(); } catch (_) {}
    try { _streamAbort?.abort();   } catch (_) {}
    // Also cancel any active WebSocket Fred handler
    if (_wsCurrentHandler) {
        _wsCurrentHandler = null;
    }
    _setStreaming(false);
}

// ── Pre-connect waiting messages ──────────────────────────────────────────
// ── Updates the pill label ────────────────────────────────────────────────
function _setPillLabel(pill, text) {
    const label = pill.querySelector('.pill-label');
    if (!label) return;
    label.textContent = text;
    chatContainer.scrollTop = chatContainer.scrollHeight;
}

async function showThinkingAndReply(prompt) {
    // Lock input while Fred responds
    _setStreaming(true);
    _streamAbort = new AbortController();

    // ── Bot row: pill sits above, bubble below ────────────────────────────────
    const row    = document.createElement('div');
    row.className = 'chat-row bot';

    // Status pill — cycles through animated dots while waiting
    const pill   = document.createElement('div');
    pill.className = 'fred-status-pill';
    pill.innerHTML = `<span class="pill-spinner"></span><span class="pill-label">Fred is thinking</span>`;

    // Animate the label with dots while waiting for first status/token
    let _dotCount = 0;
    const _dotInterval = setInterval(() => {
        const label = pill.querySelector('.pill-label');
        if (label && pill.isConnected) {
            _dotCount = (_dotCount + 1) % 4;
            label.textContent = 'Fred is thinking' + '.'.repeat(_dotCount);
        }
    }, 400);

    const bubble = document.createElement('div');
    bubble.className = 'message-content';
    bubble.style.display = 'none';   // hidden until first token arrives

    row.appendChild(pill);
    row.appendChild(bubble);
    messagesWrapper.appendChild(row);
    chatContainer.scrollTop = chatContainer.scrollHeight;

    let _fredConnected = false;

    // Save session id so we can poll for reply if user refreshes mid-stream
    if (currentFredSid) {
        localStorage.setItem('easyfind_pending_sid', currentFredSid);
    }

    // ── Auto-poll fallback ────────────────────────────────────────────────────
    // If the stream takes >90s or drops, poll every 5s for up to 3 minutes
    let _pollInterval = null;
    let _pollAttempts  = 0;
    const MAX_POLL     = 36; // 36 × 5s = 3 minutes

    function _startPolling() {
        if (_pollInterval) return;
        _setPillLabel(pill, 'Still working, please wait…');
        _pollInterval = setInterval(async () => {
            _pollAttempts++;
            if (_pollAttempts > MAX_POLL) {
                clearInterval(_pollInterval);
                _pollInterval = null;
                pill.style.display   = 'none';
                bubble.style.display = '';
                bubble.innerHTML     = '<span style="opacity:.6">⚠️ Could not reach Fred. Please try again.</span>';
                _setStreaming(false);
                return;
            }
            const sid = localStorage.getItem('easyfind_pending_sid');
            if (!sid) return;
            try {
                const r    = await fetch(`/api/fred/pending?session_id=${encodeURIComponent(sid)}`);
                const data = await r.json();
                if (data.found && data.reply) {
                    clearInterval(_pollInterval);
                    _pollInterval = null;
                    localStorage.removeItem('easyfind_pending_sid');
                    pill.style.display   = 'none';
                    bubble.style.display = '';
                    bubble.innerHTML     = _formatBotReply(data.reply);
                    chatContainer.scrollTop = chatContainer.scrollHeight;
                    saveToLocalStorage('bot', data.reply);
                    _setStreaming(false);
                }
            } catch (_) {}
        }, 5000);
    }

    // Start polling after 90 seconds if no tokens have arrived yet
    const _pollTimeout = setTimeout(() => {
        if (!hasTokens) _startPolling();
    }, 90000);

    let fullReply = '';
    let stopped   = false;
    let hasTokens = false;

    function _handleChunk(chunk) {
        if (chunk.status) {
            if (!hasTokens) {
                clearInterval(_dotInterval);
                _setPillLabel(pill, _statusPillText(chunk.status));
            }
        } else if (chunk.correction) {
            if (!hasTokens) {
                clearInterval(_dotInterval);
                _setPillLabel(pill, `✏️ ${chunk.correction}`);
            }
        } else if (chunk.token) {
            if (!hasTokens) {
                clearInterval(_dotInterval);
                clearTimeout(_pollTimeout);
                if (_pollInterval) { clearInterval(_pollInterval); _pollInterval = null; }
                pill.style.display   = 'none';
                bubble.style.display = '';
                hasTokens = true;
                localStorage.removeItem('easyfind_pending_sid');
            }
            fullReply += chunk.token;
            bubble.innerHTML = _formatBotReply(fullReply);
            chatContainer.scrollTop = chatContainer.scrollHeight;
        } else if (chunk.post_form) {
            _pendingPostDraft = chunk.post_form;
            if (!hasTokens) {
                pill.style.display   = 'none';
                bubble.style.display = '';
                hasTokens = true;
            }
            fullReply += '\n\n' + _renderPostConfirmCard(chunk.post_form);
            bubble.innerHTML = _formatBotReply(fullReply);
            chatContainer.scrollTop = chatContainer.scrollHeight;
        } else if (chunk.reply) {
            if (!hasTokens) {
                pill.style.display   = 'none';
                bubble.style.display = '';
                hasTokens = true;
            }
            fullReply = chunk.reply;
            bubble.innerHTML = _formatBotReply(fullReply);
        } else if (chunk.error) {
            pill.style.display   = 'none';
            bubble.style.display = '';
            bubble.textContent   = `⚠️ ${chunk.error}`;
            stopped = true;
        }
    }

    function _finishReply() {
        clearInterval(_dotInterval);
        clearTimeout(_pollTimeout);
        if (_pollInterval) { clearInterval(_pollInterval); _pollInterval = null; }
        if (fullReply && !stopped) {
            localStorage.removeItem('easyfind_pending_sid');
            const actions = document.createElement('div');
            actions.className = 'message-actions';
            actions.innerHTML = `
                <i class="fa-regular fa-copy action-icon-small" title="Copy" onclick="copyToClipboard(this)"></i>
                <i class="fa-solid fa-share-nodes action-icon-small" onclick="shareResponse(this)"></i>
                <i class="fa-solid fa-rotate-right action-icon-small" onclick="retryLastResponse(this)"></i>`;
            row.appendChild(actions);
            saveToLocalStorage('bot', fullReply);
        } else if (!fullReply) {
            row.remove();
        }
        _wsCurrentHandler = null;
        _setStreaming(false);
    }

    // ── Send via WebSocket (preferred — no timeout) ───────────────────────
    if (_wsReady) {
        _wsCurrentHandler = (msg) => {
            if (msg.type === 'fred_chunk')  _handleChunk(msg);
            else if (msg.type === 'fred_done') _finishReply();
            else if (msg.type === 'fred_error') {
                clearInterval(_dotInterval);
                row.remove();
                const errRow = document.createElement('div');
                errRow.className = 'chat-row bot';
                const errDiv = document.createElement('div');
                errDiv.className = 'message-content fred-error-msg';
                errDiv.textContent = '⚠️ Could not reach Fred. Please try again later.';
                const retryBtn = document.createElement('button');
                retryBtn.className = 'fred-retry-btn';
                retryBtn.innerHTML = '<i class="fa-solid fa-rotate-right"></i> Retry';
                retryBtn.addEventListener('click', () => {
                    errRow.remove();
                    showThinkingAndReply(prompt);
                });
                errDiv.appendChild(retryBtn);
                errRow.appendChild(errDiv);
                messagesWrapper.appendChild(errRow);
                chatContainer.scrollTop = chatContainer.scrollHeight;
                _wsCurrentHandler = null;
                _setStreaming(false);
            }
        };
        _ws.send(JSON.stringify({
            type:         'fred_chat',
            user_message: prompt,
            chat_history: _buildChatHistory(),
            session_id:   currentFredSid || undefined,
            is_agent:     !!(currentUser?.isAgent),
        }));
        return; // WebSocket handles the rest
    }

    // ── Fallback: HTTP SSE (if WebSocket not ready) ───────────────────────
    try {
        const res = await fetch('/api/fred/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                user_message: prompt,
                chat_history: _buildChatHistory(),
                session_id:   currentFredSid || undefined,
                is_agent:     !!(currentUser?.isAgent),
            }),
            signal: _streamAbort.signal,
        });

        _streamReader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer    = '';

        outer: while (true) {
            let readResult;
            try { readResult = await _streamReader.read(); }
            catch (_) { stopped = true; break; }
            const { done, value } = readResult;
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data:')) continue;
                const jsonStr = trimmed.slice(5).trim();
                if (jsonStr === '[DONE]') break outer;
                try { _handleChunk(JSON.parse(jsonStr)); } catch (_) {}
                if (stopped) break outer;
            }
        }
        _finishReply();

    } catch (err) {
        clearInterval(_dotInterval);
        clearTimeout(_pollTimeout);
        row.remove();
        if (err.name !== 'AbortError') {
            const errRow = document.createElement('div');
            errRow.className = 'chat-row bot';
            const errDiv = document.createElement('div');
            errDiv.className = 'message-content fred-error-msg';
            errDiv.textContent = '⚠️ Could not reach Fred. Please try again later.';
            const retryBtn = document.createElement('button');
            retryBtn.className = 'fred-retry-btn';
            retryBtn.innerHTML = '<i class="fa-solid fa-rotate-right"></i> Retry';
            retryBtn.addEventListener('click', () => {
                errRow.remove();
                showThinkingAndReply(prompt);
            });
            errDiv.appendChild(retryBtn);
            errRow.appendChild(errDiv);
            messagesWrapper.appendChild(errRow);
            chatContainer.scrollTop = chatContainer.scrollHeight;
            console.error('[AI.js] Fred fetch error:', err);
        }
        _setStreaming(false);
    }
}

function handleKeyPress(e) {
    // Enter sends, Shift+Enter inserts a newline
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
    }
}

// Close any open contact popups when clicking outside them
document.addEventListener('click', () => {
    document.querySelectorAll('.fred-contact-popup').forEach(p => {
        p.style.display = 'none';
    });
});

function retryMessage(btn, prompt) {
    // Remove the error row
    btn.closest('.chat-row')?.remove();
    // Retry sending the same message
    showThinkingAndReply(prompt);
}

// Auto-grow textarea like ChatGPT
function autoGrow(el) {
    el.style.overflowY = 'hidden';
    el.style.height    = 'auto';
    el.style.height    = Math.min(el.scrollHeight, 160) + 'px';
    if (el.scrollHeight > 160) el.style.overflowY = 'auto';
}

// ── Format Fred's reply — converts raw URLs into clickable buttons ─────────
function _formatBotReply(text) {
    // If text contains a post confirmation card, split it out and render raw HTML
    const cardStart = text.indexOf('__POST_CONFIRM_CARD__');
    const cardEnd   = text.indexOf('__END_CARD__');
    if (cardStart !== -1 && cardEnd !== -1) {
        const before  = text.slice(0, cardStart);
        const cardHtml = text.slice(cardStart + '__POST_CONFIRM_CARD__'.length, cardEnd);
        const after   = text.slice(cardEnd + '__END_CARD__'.length);
        return _escapeAndLink(before) + cardHtml + _escapeAndLink(after);
    }
    return _escapeAndLink(text);
}

function _escapeAndLink(text) {
    // ── Step 0: Extract links AND phone numbers BEFORE escaping ──────────
    // Both need to survive HTML escaping intact.

    const _waButtons  = [];
    const _linkTokens = [];

    // Extract markdown links [text](url) first — URLs may contain & which escaping breaks
    // Also capture surrounding context for WhatsApp message pre-fill
    const textNoLinks = text.replace(
        /\[([^\]]+)\]\((https?:\/\/[^\)]+)\)/g,
        (match, linkText, url, offset) => {
            const idx = _linkTokens.length;
            // For whatsapp tokens, extract the nearest property title/location from the text before this token
            let context = '';
            if (/^whatsapp$/i.test(linkText.trim())) {
                // Look back up to 300 chars for "Option N: <title> in <location>"
                const before = text.slice(Math.max(0, offset - 300), offset);
                const optMatch = before.match(/Option\s+\d+[:\-]\s*([^\n\.\[]{5,80})/i);
                if (optMatch) {
                    context = optMatch[1].trim().replace(/[*_]/g, '').slice(0, 80);
                }
            }
            _linkTokens.push({ linkText, url, context });
            return `__LINK_TOKEN_${idx}__`;
        }
    );

    // Extract Nigerian phone numbers
    const _PHONE_RE = /(?<!\d)(\+?234|0)([7-9]\d{9})(?!\d)/g;
    const textWithTokens = textNoLinks.replace(_PHONE_RE, (match) => {
        const digits = match.replace(/\D/g, '');
        const intl   = digits.startsWith('234') ? digits : '234' + digits.slice(1);
        const prefix = intl.slice(3, 5);
        if (!['70','71','80','81','90','91'].includes(prefix)) return match;
        const idx = _waButtons.length;
        _waButtons.push(intl);
        return `__WA_BTN_${idx}__`;
    });

    // Now escape HTML — tokens survive because they contain no HTML chars
    const escaped = textWithTokens
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    // Convert markdown bold **text** to <strong>
    let formatted = escaped.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

    // Convert markdown bullets * item or - item
    formatted = formatted.replace(/^[\*\-] (.+)$/gm, '• $1');

    // Restore link tokens as proper buttons
    _linkTokens.forEach(({ linkText, url, context }, idx) => {
        const isViewLink = /^view\s*link$/i.test(linkText.trim());
        const isWhatsApp = /^whatsapp$/i.test(linkText.trim());
        let btn;
        if (isWhatsApp) {
            const num     = url.replace(/\D/g, '');
            const waMsg   = encodeURIComponent(
                `Hi, I saw your property listing${context ? ' (' + context + ')' : ''} on EasyFind and I'm interested. Please can you give me more details?`
            );
            const waUrl   = `https://wa.me/${num}?text=${waMsg}`;
            const callUrl = `tel:+${num}`;
            const popupId = `contact-popup-${Math.random().toString(36).slice(2, 8)}`;
            btn = `<span class="fred-contact-wrap">
                <button class="fred-contact-btn" onclick="(function(e){e.stopPropagation();var p=document.getElementById('${popupId}');p.style.display=p.style.display==='flex'?'none':'flex';})(event)">
                    <i class="fa-solid fa-address-book"></i> Contact Agent
                </button>
                <div class="fred-contact-popup" id="${popupId}" style="display:none;">
                    <a href="${callUrl}" class="fred-contact-option fred-call-btn">
                        <i class="fa-solid fa-phone"></i> Direct Call
                    </a>
                    <a href="${waUrl}" target="_blank" rel="noopener noreferrer" class="fred-contact-option fred-wa-option">
                        <i class="fa-brands fa-whatsapp"></i> Message on WhatsApp
                    </a>
                </div>
            </span>`;
        } else {
            const label = isViewLink ? 'View Link' : linkText;
            btn = `<a href="${url}" target="_blank" rel="noopener noreferrer" class="fred-link-btn"><i class="fa-solid fa-arrow-up-right-from-square"></i> ${label}</a>`;
        }
        formatted = formatted.replace(`__LINK_TOKEN_${idx}__`, btn);
    });

    // Convert bare https:// URLs to buttons showing "View Link" — never expose domain
    formatted = formatted.replace(
        /(?<!\(|")(https?:\/\/[^\s<>"&\)]+)/g,
        raw => {
            const url = raw.replace(/[.,;:!?\)\]]+$/, '');
            return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="fred-link-btn"><i class="fa-solid fa-arrow-up-right-from-square"></i> View Link</a>`;
        }
    );

    // Convert bare easyfind.com.ng/... links to buttons
    formatted = formatted.replace(
        /(?<![/"'>])(easyfind\.com\.ng(\/[^\s<>"&\)]*)?)/g,
        (match) => `<a href="https://${match}" target="_blank" rel="noopener noreferrer" class="fred-link-btn"><i class="fa-solid fa-arrow-up-right-from-square"></i> View Link</a>`
    );

    // ── Restore phone number tokens as Contact Agent popups ──────────────
    _waButtons.forEach((intl, idx) => {
        // Extract nearby property context from formatted text
        const tokenPos   = formatted.indexOf(`__WA_BTN_${idx}__`);
        const nearbyText = tokenPos > 0 ? formatted.slice(Math.max(0, tokenPos - 400), tokenPos) : '';
        // Strip any HTML tags left in the nearby text before searching
        const cleanNearby = nearbyText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
        const optMatch   = cleanNearby.match(/Option\s*\d+[:\-\s]+([^•\n<]{5,100})/i);
        const context    = optMatch ? optMatch[1].trim().replace(/\.$/, '').slice(0, 100) : '';

        const waMsg   = encodeURIComponent(
            `Hi, I saw your property listing${context ? ' (' + context + ')' : ''} on EasyFind and I'm interested. Please can you give me more details?`
        );
        const waUrl   = `https://wa.me/${intl}?text=${waMsg}`;
        const callUrl = `tel:+${intl}`;
        const popupId = `contact-popup-wa-${idx}-${Math.random().toString(36).slice(2, 8)}`;
        const btn     = `<span class="fred-contact-wrap">
            <button class="fred-contact-btn" onclick="(function(e){e.stopPropagation();var p=document.getElementById('${popupId}');p.style.display=p.style.display==='flex'?'none':'flex';})(event)">
                <i class="fa-solid fa-address-book"></i> Contact Agent
            </button>
            <div class="fred-contact-popup" id="${popupId}" style="display:none;">
                <a href="${callUrl}" class="fred-contact-option fred-call-btn">
                    <i class="fa-solid fa-phone"></i> Direct Call
                </a>
                <a href="${waUrl}" target="_blank" rel="noopener noreferrer" class="fred-contact-option fred-wa-option">
                    <i class="fa-brands fa-whatsapp"></i> Message on WhatsApp
                </a>
            </div>
        </span>`;
        formatted = formatted.replace(`__WA_BTN_${idx}__`, btn);
    });

    // Convert newlines to <br>
    formatted = formatted.replace(/\n/g, '<br>');

    return formatted;
}

// ── Property posting confirmation card ────────────────────────────────────
function _renderPostConfirmCard(draft) {
    const price = draft.price ? `₦${Number(draft.price).toLocaleString('en-NG')}` : 'Not set';
    const isLand = draft.type === 'land';
    const bedsBaths = isLand ? '' : `
      <div class="fpc-row"><span>Bedrooms</span><span>${draft.beds ?? 0}</span></div>
      <div class="fpc-row"><span>Bathrooms</span><span>${draft.baths ?? 0}</span></div>`;

    return `\n\n__POST_CONFIRM_CARD__<div class="fred-post-card">
  <div class="fpc-header"><i class="fa-solid fa-house-circle-check"></i> Ready to post</div>
  <div class="fpc-details">
    <div class="fpc-row"><span>Title</span><span>${draft.title || '—'}</span></div>
    <div class="fpc-row"><span>Type</span><span>${draft.type || '—'}</span></div>
    <div class="fpc-row"><span>Category</span><span>${draft.category || '—'}</span></div>
    <div class="fpc-row"><span>Price</span><span>${price}</span></div>
    <div class="fpc-row"><span>Location</span><span>${draft.location || '—'}</span></div>
    ${bedsBaths}
    <div class="fpc-row desc-row"><span>Description</span><span>${(draft.description || 'None').slice(0, 100)}${(draft.description || '').length > 100 ? '…' : ''}</span></div>
  </div>
  <div class="fpc-upload-area" id="fredUploadArea">
    <label class="fpc-upload-label" for="fredFileInput">
      <i class="fa-solid fa-images"></i>
      <span>Drop photos &amp; video here, or <u>click to browse</u></span>
      <small>At least 1 photo required · max 19 photos + 1 video</small>
    </label>
    <input type="file" id="fredFileInput" accept="image/*,video/mp4,video/mov,video/webm,video/avi" multiple style="display:none" onchange="fredOnFilePick(this)">
    <div class="fpc-previews" id="fredPreviews"></div>
  </div>
  <div class="fred-post-actions">
    <button class="fred-post-btn confirm" id="fredPostBtn" onclick="submitPostFromFred()" ${_agentAttachFiles.length > 0 ? '' : 'disabled'}>
      <i class="fa-solid fa-paper-plane"></i> Post property ${_agentAttachFiles.length > 0 ? `(${_agentAttachFiles.length} file${_agentAttachFiles.length > 1 ? 's' : ''} ready)` : ''}
    </button>
    <button class="fred-post-btn cancel" onclick="cancelPostFromFred()">
      <i class="fa-solid fa-xmark"></i> Cancel
    </button>
  </div>
  <p class="fpc-note"><i class="fa-solid fa-location-dot"></i> Location pin defaults to Enugu centre — update it from your dashboard after posting.</p>
</div>__END_CARD__`;
}

// ── File picker handler (inside the confirmation card) ─────────────────────
function fredOnFilePick(input) {
    const previews = document.getElementById('fredPreviews');
    const btn      = document.getElementById('fredPostBtn');
    if (!previews) return;
    previews.innerHTML = '';
    const files = Array.from(input.files);
    // Sync with the global attach state so submitPostFromFred picks them up
    _agentAttachFiles = files;
    files.forEach(f => {
        const div = document.createElement('div');
        div.className = 'fpc-thumb';
        if (f.type.startsWith('image/')) {
            const img = document.createElement('img');
            img.src = URL.createObjectURL(f);
            div.appendChild(img);
        } else {
            div.innerHTML = `<i class="fa-solid fa-film"></i><span>${f.name.slice(0,16)}</span>`;
        }
        previews.appendChild(div);
    });
    if (btn) btn.disabled = files.length === 0;
}

// ── Agent attach button — standalone file picker in input bar ─────────────
function onAgentFilePick(input) {
    _agentAttachFiles = Array.from(input.files);
    const strip  = document.getElementById('agentAttachStrip');
    const thumbs = document.getElementById('agentAttachThumbs');
    if (!strip || !thumbs) return;

    if (_agentAttachFiles.length === 0) {
        strip.style.display = 'none';
        return;
    }

    thumbs.innerHTML = '';
    _agentAttachFiles.forEach(f => {
        const div = document.createElement('div');
        div.className = 'aas-thumb';
        if (f.type.startsWith('image/')) {
            const img = document.createElement('img');
            img.src = URL.createObjectURL(f);
            div.appendChild(img);
        } else {
            div.innerHTML = `<i class="fa-solid fa-film"></i><span>${f.name.slice(0, 10)}</span>`;
        }
        thumbs.appendChild(div);
    });

    strip.style.display = 'flex';

    // Update attach button to show count badge
    const btn = document.getElementById('agentAttachBtn');
    if (btn) btn.title = `${_agentAttachFiles.length} file${_agentAttachFiles.length > 1 ? 's' : ''} attached`;
}

function clearAgentAttach() {
    _agentAttachFiles = [];
    const input  = document.getElementById('agentFileInput');
    const strip  = document.getElementById('agentAttachStrip');
    const btn    = document.getElementById('agentAttachBtn');
    if (input) input.value = '';
    if (strip) strip.style.display = 'none';
    if (btn)   btn.title = 'Attach photos / video';
}

async function submitPostFromFred() {
    if (!_pendingPostDraft) return;
    const draft = _pendingPostDraft;

    // Prefer files already attached via the input bar; fall back to the card picker
    const cardInput = document.getElementById('fredFileInput');
    const cardFiles = cardInput ? Array.from(cardInput.files) : [];
    const files = _agentAttachFiles.length > 0 ? _agentAttachFiles : cardFiles;

    const btn = document.getElementById('fredPostBtn');

    if (files.length === 0) return;

    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Posting…'; }

    try {
        const fd = new FormData();
        fd.append('title',       draft.title       || '');
        fd.append('type',        draft.type        || '');
        fd.append('category',    draft.category    || '');
        fd.append('price',       String(draft.price || 0));
        fd.append('location',    draft.location    || '');
        fd.append('beds',        String(draft.beds  ?? 0));
        fd.append('baths',       String(draft.baths ?? 0));
        fd.append('description', draft.description || '');

        const imageExts = ['.jpg','.jpeg','.png','.gif','.webp'];
        files.forEach(f => {
            const ext = f.name.split('.').pop().toLowerCase();
            if (imageExts.includes('.' + ext)) {
                fd.append('images', f);
            } else {
                fd.append('video', f);
            }
        });

        const res  = await fetch('/api/fred/post-property', { method: 'POST', body: fd });
        const data = await res.json();

        _pendingPostDraft = null;
        clearAgentAttach();   // clean up the input bar too

        if (data.success) {
            const msg = `✅ Your property is now live!\n\n${data.postUrl}\n\nTip: visit your dashboard to update the map pin and add more details.`;
            appendMessageUI('bot', msg);
            saveToLocalStorage('bot', msg);
        } else {
            appendMessageUI('bot', `⚠️ Could not post: ${data.message}`);
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Post property'; }
        }
    } catch (_) {
        appendMessageUI('bot', '⚠️ Network error — please check your connection and try again.');
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Post property'; }
    }
}

function cancelPostFromFred() {
    _pendingPostDraft = null;
    appendMessageUI('bot', 'No problem, the listing has been cancelled. Let me know if you need anything else.');
    saveToLocalStorage('bot', 'Property posting cancelled.');
}

// ── Live presence WebSocket ────────────────────────────────────────────────
// Opens a persistent WS to the server so admin can see this visitor live.
// Sends: identify (on connect), page_change (on navigation).
// The server broadcasts presence_snapshot to all admin WS connections.
let _presenceWS = null;

function _connectPresenceWS() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws    = new WebSocket(`${proto}://${location.host}`);
    _presenceWS = ws;

    ws.addEventListener('open', () => {
        ws.send(JSON.stringify({
            type:    'identify',
            name:    currentUser?.name    || null,
            isAgent: !!currentUser?.isAgent,
            isAdmin: false,
            page:    location.pathname,
        }));
    });

    ws.addEventListener('close', () => {
        // Reconnect after 5 s if the page is still open
        setTimeout(() => {
            if (document.visibilityState !== 'hidden') _connectPresenceWS();
        }, 5000);
    });

    ws.addEventListener('error', () => ws.close());
}

// Notify server when the user navigates within the SPA
function _notifyPageChange(page) {
    if (_presenceWS && _presenceWS.readyState === WebSocket.OPEN) {
        _presenceWS.send(JSON.stringify({ type: 'page_change', page }));
    }
}
