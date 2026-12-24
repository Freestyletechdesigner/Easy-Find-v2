# Easy Find — Agent Verification Subscription System

## Overview

Agent verification is now subscription-based. Agents pay a recurring fee to unlock the **Verified Agent** badge, which appears on their profile and all their listings. Agents verified directly by an admin get free permanent verification — no payment required, ever.

---

## Pricing

| Plan    | Price      | Duration | Notes                                      |
|---------|------------|----------|--------------------------------------------|
| Monthly | ₦1,450     | 30 days  | Renew each month                           |
| Yearly  | ₦14,550    | 365 days | Saves ₦2,850 vs paying monthly (17% off)  |
| Admin   | Free       | Forever  | Granted by admin — never expires           |

---

## How It Works

### For Agents (self-service)

1. Agent visits `/verification-payment` and sees two plan cards (Monthly / Yearly).
2. Agent clicks a plan button — the browser calls `POST /api/verification/initialize-payment` with `{ plan: 'monthly' | 'yearly' }`.
3. The server creates a Paystack transaction with the correct amount and redirects the agent to Paystack's hosted checkout.
4. After payment Paystack redirects back to `/agent-verification?reference=...`.
5. The server verifies the reference against Paystack's API, reads `plan` from the transaction metadata, and updates the agent record:
   - `verifyPayment: true`
   - `verifySubscriptionPlan: 'monthly' | 'yearly'`
   - `verifySubscriptionStatus: 'active'`
   - `verifySubscriptionExpiry: Date` (now + 30 or 365 days)
6. Agent is now inside the verification page and completes the live biometric face check.
7. On passing, `isVerified` and `stand = 'Verified Agent'` are set.

A Paystack webhook (`POST /api/verification/webhook`) performs the same DB update as a redundant backup in case the redirect is interrupted.

### For Agents Verified by Admin

1. Admin opens the **Agents** page in the admin dashboard.
2. Admin edits the agent and sets **Stand → Verified Agent**.
3. The server sets:
   - `stand: 'Verified Agent'`
   - `isVerified: true`
   - `verifyFreeForever: true`
   - `verifyPayment: true`
   - `verifySubscriptionPlan: 'admin_granted'`
   - `verifySubscriptionStatus: 'active'`
   - `verifySubscriptionExpiry: null` (never expires)
4. The agent gets the Verified badge immediately — **no payment or biometric check required**.
5. If the admin later sets the agent back to **Not verified**, `verifyFreeForever` and `isVerified` are cleared.

---

## Subscription Expiry

A cron job runs daily at midnight (`0 0 * * *`). It finds all agents whose `verifySubscriptionExpiry` has passed and whose `verifyFreeForever` is not set, then:

- Sets `verifySubscriptionStatus: 'expired'`
- Clears `verifyPayment`
- Clears `isVerified`
- Sets `stand: 'Not verified'`

The agent loses the badge and must renew their subscription to regain it.

---

## Access Gate Logic

Any agent trying to reach `/agent-verification` passes through the following check (in order):

1. `verifyFreeForever === true` → **allow** (admin-granted)
2. `stand === 'Verified Agent'` → **allow** (admin-set)
3. `verifyPayment === true` → **allow** (legacy one-time payment, kept for backward compatibility)
4. `verifySubscriptionStatus === 'active'` **AND** `verifySubscriptionExpiry > now` → **allow**
5. None of the above → redirect to `/verification-payment`

---

## Database Fields (AgentUser model)

| Field | Type | Description |
|---|---|---|
| `verifyPayment` | Boolean | True if any payment was ever made (legacy + subscription flag) |
| `isVerified` | Boolean | True after a successful biometric face check |
| `stand` | String | `'Not verified'` or `'Verified Agent'` — displayed on profile/listings |
| `verifySubscriptionPlan` | String | `'monthly'`, `'yearly'`, `'admin_granted'`, or `null` |
| `verifySubscriptionStatus` | String | `'active'`, `'expired'`, `'cancelled'`, or `null` |
| `verifySubscriptionExpiry` | Date | When the current period ends (`null` for admin-granted) |
| `verifyFreeForever` | Boolean | Admin-granted free permanent verification |
| `verificationData.livenessScore` | Number | Face match score (0–1) from biometric check |
| `verificationData.verifiedAt` | Date | Timestamp of successful biometric check |

---

## API Endpoints

### `GET /api/verification/plans`
Returns the available plan catalogue. No authentication required.

**Response:**
```json
{
  "success": true,
  "plans": {
    "monthly": { "label": "Monthly", "price": 1450, "priceFormatted": "₦1,450", "days": 30 },
    "yearly":  { "label": "Yearly",  "price": 14550, "priceFormatted": "₦14,550", "days": 365, "saving": "17% off" }
  }
}
```

---

### `POST /api/verification/initialize-payment`
Requires agent session. Creates a Paystack checkout for the chosen plan.

**Request body:**
```json
{ "plan": "monthly" }
```
or
```json
{ "plan": "yearly" }
```

**Success response:**
```json
{
  "success": true,
  "authorization_url": "https://checkout.paystack.com/...",
  "reference": "ref_..."
}
```

---

### `POST /api/verification/webhook`
Paystack webhook. Verifies HMAC signature, then activates the subscription on `charge.success`.

Configure the webhook URL in your Paystack dashboard:
```
https://easyfind.com.ng/api/verification/webhook
```

---

### `GET /api/verification/subscription-status`
Requires agent session. Returns the agent's current subscription state.

**Response:**
```json
{
  "success": true,
  "isFree": false,
  "isActive": true,
  "isVerified": true,
  "plan": "yearly",
  "status": "active",
  "expiry": "2027-12-25T00:00:00.000Z"
}
```
For admin-granted agents: `isFree: true`, `plan: "admin_granted"`, `expiry: null`.

---

### `GET /api/face/status`
Requires agent session. Returns whether the agent has completed biometric verification.

---

### `POST /api/face/verify-live`
Requires agent session **and** active subscription access. Receives `{ selfieBase64, distance, faceDetected }` from the browser and marks the agent as verified if the face distance is ≤ 0.50.

---

### `PATCH /api/admin/agents/:id`
Admin only. Setting `stand: "Verified Agent"` now also sets `verifyFreeForever: true`, `isVerified: true`, and marks the subscription as `admin_granted` with no expiry. Setting `stand: "Not verified"` clears all free-forever and verified flags.

---

## Environment Variables

| Variable | Description |
|---|---|
| `PAYSTACK_SECRET_KEY` | Paystack secret key (use live key in production) |
| `APP_URL` | Base URL of the site, e.g. `https://easyfind.com.ng` |

---

## Files Changed

| File | Change |
|---|---|
| `model/AgentUser.js` | Added `verifySubscriptionPlan`, `verifySubscriptionStatus`, `verifySubscriptionExpiry`, `verifyFreeForever` fields |
| `routes/agent-verification.js` | Replaced one-time ₦3,000 gate with monthly/yearly plans; added `/api/verification/plans` and `/api/verification/subscription-status`; added daily cron to expire subscriptions |
| `routes/agent.js` | Admin PATCH now sets `verifyFreeForever`, `isVerified`, and subscription fields when granting/revoking verification |
| `app.js` | `/agent-verification` page gate now checks subscription + free-forever; Paystack callback sets subscription fields from metadata |
| `verification-payment/index.html` | Replaced single ₦3,000 card with two plan cards (₦1,450/month, ₦14,550/year) |
| `README-V2.md` | This document |

---

## Renewal Flow

There is no automatic recurring charge. When a subscription expires:

1. The agent is notified (badge disappears from their dashboard).
2. The agent visits `/verification-payment` and selects a plan to renew.
3. A new Paystack checkout is created and the cycle repeats.

If you want auto-renewal in the future, Paystack's subscription API (`plan` + `customer` objects) can be integrated — the architecture already supports it since all subscription state is stored on the agent document.
