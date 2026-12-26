/**
 * WhatsApp Integration Service
 * THE INVITATION PALACE
 * 
 * Provides:
 * 1. 100% Free Manual WhatsApp Workflow via official wa.me click-to-chat links and message copying.
 * 2. Official Meta WhatsApp Cloud API integration structure (strictly opt-in, disabled by default to ensure zero cost).
 * 3. Webhook handling for delivery and read receipts.
 */

const { getDb } = require('../config/db');
const { formatDisplayDate } = require('./templateEngine');

/**
 * Generate official WhatsApp Click-to-Chat Link (wa.me)
 * This is 100% free, officially supported by WhatsApp, and requires zero paid APIs.
 * 
 * @param {string} phone International phone number with country code (e.g. "+919876543210")
 * @param {string} message Rendered text message
 * @returns {string} URL
 */
function generateWaLink(phone, message) {
  if (!phone) return '';
  // wa.me format expects digits only without leading '+' or symbols
  const cleanPhone = phone.replace(/\D/g, '');
  const encodedText = encodeURIComponent(message || '');
  return `https://wa.me/${cleanPhone}?text=${encodedText}`;
}

/**
 * Resolve Meta Cloud API configuration.
 * Environment variables take precedence over database settings for secure token storage.
 */
function getMetaConfig() {
  const db = getDb();
  const settingsRows = db.prepare(`
    SELECT key, value FROM settings WHERE key IN (
      'whatsapp_mode', 'meta_api_enabled', 'meta_phone_number_id',
      'meta_waba_id', 'meta_access_token', 'meta_api_version',
      'meta_template_name', 'meta_template_language', 'meta_webhook_verify_token'
    )
  `).all();

  const settings = {};
  settingsRows.forEach(r => { settings[r.key] = r.value; });

  const whatsappMode = (process.env.WHATSAPP_MODE || settings.whatsapp_mode || 'manual_free').trim();
  const metaApiEnabled = (process.env.META_API_ENABLED ?? settings.meta_api_enabled ?? '0').toString().trim() === '1';
  const phoneNumberId = (process.env.META_PHONE_NUMBER_ID || settings.meta_phone_number_id || '').trim();
  const wabaId = (process.env.META_WABA_ID || settings.meta_waba_id || '').trim();
  const accessToken = (process.env.META_ACCESS_TOKEN || settings.meta_access_token || '').trim();
  const apiVersion = (process.env.META_API_VERSION || settings.meta_api_version || 'v21.0').trim();
  const templateName = (process.env.META_TEMPLATE_NAME || settings.meta_template_name || 'wedding_event_reminder').trim();
  const languageCode = (process.env.META_TEMPLATE_LANGUAGE || settings.meta_template_language || 'en').trim();
  const webhookVerifyToken = (process.env.META_WEBHOOK_VERIFY_TOKEN || settings.meta_webhook_verify_token || 'palace_verify_token_secure_2026').trim();

  return {
    whatsappMode,
    metaApiEnabled,
    isMetaActive: whatsappMode === 'meta_cloud_api' && metaApiEnabled,
    phoneNumberId,
    wabaId,
    accessToken,
    apiVersion,
    templateName,
    languageCode,
    webhookVerifyToken
  };
}

/**
 * Build non-empty Meta template body parameters for `wedding_event_reminder` ({{1}} to {{7}}).
 * Meta Cloud API rejects empty strings in template parameters.
 * {{1}} Guest Name, {{2}} Event, {{3}} Hosted by, {{4}} Date, {{5}} Time, {{6}} Venue, {{7}} Digital Invitation.
 */
function buildReminderTemplateParams(item) {
  if ((process.env.META_TEMPLATE_STATIC || '').trim() === '1') {
    return [];
  }

  const safe = (val, fallback) => {
    const str = String(val ?? '').trim();
    return str.length > 0 ? str : fallback;
  };

  const formattedDate = formatDisplayDate(item.event_date) || safe(item.event_date, 'Upcoming');

  const venueLabel = item.venue_address
    ? `${safe(item.venue_name, 'Event Venue')}, ${String(item.venue_address).trim()}`
    : safe(item.venue_name, 'Event Venue');

  return [
    safe(item.guest_name, 'Guest'),
    safe(item.event_name, 'Wedding Event'),
    safe(item.host_name, 'Our Family'),
    formattedDate,
    safe(item.event_time, 'Scheduled Time'),
    venueLabel,
    safe(item.digital_card_link, 'Shared separately')
  ];
}

/**
 * Send message via Official Meta Cloud API (if configured and enabled)
 * Uses approved WhatsApp templates when templateName is configured, otherwise falls back to text.
 */
async function sendViaMetaCloudApi({ toPhone, messageText, templateName = null, languageCode = null, bodyParameters = null }) {
  const config = getMetaConfig();

  if (!config.isMetaActive || !config.phoneNumberId || !config.accessToken) {
    return {
      success: false,
      mode: 'manual_free',
      error: 'Meta Cloud API is disabled or missing Phone Number ID / Access Token.',
      message: 'Automatic Meta Cloud API is disabled or unconfigured to ensure ZERO cost. Use the Free Manual WhatsApp workflow.'
    };
  }

  const cleanRecipient = String(toPhone || '').replace(/\D/g, '');
  if (!cleanRecipient) {
    return {
      success: false,
      mode: 'meta_cloud_api',
      error: 'Invalid recipient phone number.'
    };
  }

  const resolvedTemplate = (templateName || config.templateName || '').trim();
  const resolvedLanguage = (languageCode || config.languageCode || 'en').trim();

  try {
    const url = `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`;

    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: cleanRecipient
    };

    if (resolvedTemplate) {
      payload.type = 'template';
      payload.template = {
        name: resolvedTemplate,
        language: {
          code: resolvedLanguage
        }
      };

      if (Array.isArray(bodyParameters) && bodyParameters.length > 0) {
        payload.template.components = [
          {
            type: 'body',
            parameters: bodyParameters.map(param => ({
              type: 'text',
              text: String(param ?? '').trim() || '-'
            }))
          }
        ];
      }
    } else {
      payload.type = 'text';
      payload.text = {
        preview_url: false,
        body: messageText
      };
    }

    const retryableCodes = new Set([130429, 131048, 131056, 80007, 2, 1]);
    const maxAttempts = 3;
    let data = null;
    let response = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${config.accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15000)
        });

        data = await response.json();

        if (response.ok) {
          break;
        }

        const errCode = data?.error?.code;
        const isRetryable = response.status === 429 || response.status >= 500 || retryableCodes.has(errCode);
        if (isRetryable && attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, attempt * 1500));
          continue;
        }

        const errDetail = data?.error?.error_data?.details || data?.error?.message || `Meta API HTTP ${response.status}`;
        const errMsg = errCode ? `[#${errCode}] ${errDetail}` : errDetail;
        const isNotOnWhatsApp = errCode === 131026 || /undeliverable|not a whatsapp|not registered/i.test(errDetail);
        return {
          success: false,
          mode: 'meta_cloud_api',
          error: isNotOnWhatsApp ? 'Not on WhatsApp' : errMsg,
          code: errCode,
          isNotOnWhatsApp
        };
      } catch (fetchErr) {
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, attempt * 1500));
          continue;
        }
        throw fetchErr;
      }
    }

    const messageId = data?.messages?.[0]?.id;

    // Deduct estimated per-message cost from tracked prepaid balance
    try {
      const db = getDb();
      const balRow = db.prepare(`SELECT value FROM settings WHERE key = 'meta_prepaid_balance'`).get();
      const costRow = db.prepare(`SELECT value FROM settings WHERE key = 'meta_cost_per_message'`).get();
      const currentBalance = parseFloat(balRow?.value || '0') || 0;
      const msgCost = parseFloat(costRow?.value || '0.145') || 0;
      if (currentBalance > 0 && msgCost > 0) {
        const nextBalance = Math.max(0, Number((currentBalance - msgCost).toFixed(3)));
        db.prepare(`
          INSERT INTO settings (key, value, updated_at)
          VALUES ('meta_prepaid_balance', ?, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
        `).run(String(nextBalance));
      }
    } catch (balErr) {
      console.warn('[WhatsApp Service] Could not update tracked prepaid balance:', balErr.message);
    }

    return {
      success: true,
      mode: 'meta_cloud_api',
      messageId: messageId || 'META_' + Date.now(),
      raw: data
    };
  } catch (error) {
    console.error('[WhatsApp Service] Meta Cloud API Error:', error.message);

    return {
      success: false,
      mode: 'meta_cloud_api',
      error: error.message
    };
  }
}

/**
 * Handle incoming Meta Webhook payload (status updates)
 */
function processWebhookPayload(body) {
  const db = getDb();

  try {
    const entry = body.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const statuses = value?.statuses;

    if (statuses && Array.isArray(statuses)) {
      for (const st of statuses) {
        const msgId = st.id;
        const status = st.status; // sent, delivered, read, failed

        if (msgId) {
          const errObj = st.errors?.[0];
          const errCode = errObj?.code;
          const rawReason = errObj?.error_data?.details || errObj?.message || errObj?.title || '';
          const isNotOnWhatsApp = status === 'failed' && (
            errCode === 131026 || /undeliverable|not a whatsapp|not registered/i.test(rawReason)
          );

          const normalizedStatus = isNotOnWhatsApp
            ? 'N/W'
            : status.charAt(0).toUpperCase() + status.slice(1);
          const failureReason = status === 'failed'
            ? (isNotOnWhatsApp ? 'Not on WhatsApp' : (rawReason || 'Meta Cloud API delivery failed'))
            : null;

          db.prepare(`
            UPDATE message_history
            SET status = ?
            WHERE provider_message_id = ?
          `).run(normalizedStatus, msgId);

          if (failureReason) {
            db.prepare(`
              UPDATE reminders
              SET status = ?,
                  failure_reason = ?,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = (
                SELECT reminder_id FROM message_history WHERE provider_message_id = ? LIMIT 1
              )
            `).run(normalizedStatus, failureReason, msgId);
          } else {
            db.prepare(`
              UPDATE reminders
              SET status = ?,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = (
                SELECT reminder_id FROM message_history WHERE provider_message_id = ? LIMIT 1
              )
            `).run(normalizedStatus, msgId);
          }
        }
      }
    }

    // Handle incoming guest replies
    const incomingMessages = value?.messages;
    const contacts = value?.contacts || [];
    if (incomingMessages && Array.isArray(incomingMessages)) {
      const insertReply = db.prepare(`
        INSERT OR IGNORE INTO incoming_messages (
          provider_message_id, sender_phone, sender_name, guest_id, message_type, message_text, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for (const msg of incomingMessages) {
        const msgId = msg.id || ('IN_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
        const rawFrom = String(msg.from || '').replace(/\D/g, '');
        if (!rawFrom) continue;

        const contactMatch = contacts.find(c => String(c.wa_id || '').replace(/\D/g, '') === rawFrom) || contacts[0];
        const profileName = contactMatch?.profile?.name || '';

        const last10 = rawFrom.length >= 10 ? rawFrom.slice(-10) : rawFrom;
        const guest = db.prepare(`
          SELECT id, full_name FROM guests
          WHERE mobile LIKE ?
          ORDER BY id DESC LIMIT 1
        `).get(`%${last10}`);

        const msgType = msg.type || 'text';
        let msgText = '';
        if (msgType === 'text') {
          msgText = msg.text?.body || '';
        } else if (msgType === 'button') {
          msgText = msg.button?.text || msg.button?.payload || '[Button Reply]';
        } else if (msgType === 'interactive') {
          msgText = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '[Interactive Reply]';
        } else {
          msgText = `[${msgType} message]`;
        }

        const receivedAt = msg.timestamp
          ? new Date(Number(msg.timestamp) * 1000).toISOString().replace('T', ' ').slice(0, 19)
          : new Date().toISOString().replace('T', ' ').slice(0, 19);

        insertReply.run(
          msgId,
          '+' + rawFrom,
          guest?.full_name || profileName || 'Guest',
          guest?.id || null,
          msgType,
          msgText,
          receivedAt
        );
      }
    }
    return { success: true };
  } catch (err) {
    console.error('[WhatsApp Service] Error processing webhook payload:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Ensure the configured WhatsApp Business Account (WABA) is subscribed to this app's webhook
 * so live incoming guest replies are forwarded to /api/whatsapp/webhook.
 */
async function subscribeWabaToWebhook() {
  const config = getMetaConfig();
  if (!config.isMetaActive || !config.wabaId || !config.accessToken) {
    return { success: false, skipped: true, error: 'Meta WABA ID or Access Token not configured.' };
  }

  try {
    const url = `https://graph.facebook.com/${config.apiVersion}/${config.wabaId}/subscribed_apps`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.accessToken}`,
        'Content-Type': 'application/json'
      }
    });
    const data = await response.json();
    if (!response.ok || !data.success) {
      return {
        success: false,
        error: data?.error?.message || `HTTP ${response.status}`
      };
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

module.exports = {
  generateWaLink,
  getMetaConfig,
  buildReminderTemplateParams,
  sendViaMetaCloudApi,
  processWebhookPayload,
  subscribeWabaToWebhook
};
