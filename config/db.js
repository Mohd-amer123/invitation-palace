/**
 * Database Configuration & Initialization
 * Resilient SQLite Architecture
 * Supports better-sqlite3 with automatic fallback to built-in node:sqlite
 * THE INVITATION PALACE
 */

const fs = require('fs');
const path = require('path');
const { hashPassword } = require('../utils/security');
const { EVENT_CATEGORIES } = require('./constants');

const DB_DIR = path.join(__dirname, '..', 'database');
const DB_PATH = path.join(DB_DIR, 'invitation_palace.db');
const BACKUPS_DIR = path.join(DB_DIR, 'backups');

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}
if (!fs.existsSync(BACKUPS_DIR)) {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
}

let dbInstance = null;

function getDb() {
  if (dbInstance) {
    return dbInstance;
  }

  let db = null;

  const tursoUrl = (process.env.TURSO_DATABASE_URL || '').trim();
  const tursoToken = (process.env.TURSO_AUTH_TOKEN || '').trim();

  if (tursoUrl && tursoToken) {
    try {
      const LibsqlDatabase = require('libsql');
      db = new LibsqlDatabase(DB_PATH, {
        syncUrl: tursoUrl,
        authToken: tursoToken
      });
      db.sync();
      db.exec('PRAGMA foreign_keys = ON;');
      console.log('[Database] Connected via Turso libSQL cloud sync (permanent storage).');

      // libSQL embedded-replica sync does not support explicit BEGIN/ROLLBACK via exec()
      db.transaction = function (fn) {
        return function (...args) {
          return fn(...args);
        };
      };

      // Keep local embedded replica synced with Turso Cloud
      setInterval(() => {
        try {
          db.sync();
        } catch (syncErr) {
          console.warn('[Database] Periodic Turso sync warning:', syncErr.message);
        }
      }, 60000).unref();
    } catch (tursoErr) {
      console.error('[Database] Turso libSQL connection failed, falling back to local SQLite:', tursoErr.message);
      db = null;
    }
  }

  if (!db) {
    try {
      const Database = require('better-sqlite3');
      db = new Database(DB_PATH);
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      console.log('[Database] Connected via better-sqlite3.');
    } catch (err) {
      try {
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(DB_PATH);
        db.exec('PRAGMA foreign_keys = ON;');
        console.log('[Database] Connected via Node built-in node:sqlite.');
      } catch (builtinErr) {
        throw new Error('No SQLite driver available. Please run "npm install" to install better-sqlite3.');
      }
    }
  }

  if (!db.transaction) {
    db.transaction = function (fn) {
      return function (...args) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = fn(...args);
          db.exec('COMMIT');
          return result;
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch (rbErr) {}
          throw error;
        }
      };
    };
  }

  if (!db.backup) {
    db.backup = function (backupFilePath) {
      return new Promise((resolve, reject) => {
        try {
          fs.copyFileSync(DB_PATH, backupFilePath);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    };
  }

  dbInstance = db;
  return dbInstance;
}

function initDb() {
  const db = getDb();

  const schemaQueries = `
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT DEFAULT 'admin',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_code TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      mobile TEXT NOT NULL,
      email TEXT,
      address TEXT,
      order_reference TEXT,
      registration_date DATE DEFAULT (DATE('now')),
      notes TEXT,
      status TEXT DEFAULT 'Active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      event_name TEXT NOT NULL,
      event_category TEXT NOT NULL,
      host_name TEXT NOT NULL,
      event_date DATE NOT NULL,
      event_time TEXT NOT NULL,
      venue_name TEXT NOT NULL,
      venue_address TEXT NOT NULL,
      maps_link TEXT,
      digital_card_link TEXT,
      description TEXT,
      reminder_days TEXT DEFAULT '7,3,1',
      reminder_time TEXT DEFAULT '10:00',
      status TEXT DEFAULT 'Active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS guests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT,
      mobile TEXT NOT NULL,
      email TEXT,
      preferred_language TEXT DEFAULT 'English',
      consent_status INTEGER DEFAULT 1,
      consent_date DATE DEFAULT (DATE('now')),
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS event_guests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      guest_id INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
      rsvp_status TEXT DEFAULT 'Pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(event_id, guest_id)
    );

    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      stage_days INTEGER NOT NULL UNIQUE,
      stage_name TEXT NOT NULL,
      template_text TEXT NOT NULL,
      is_active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      guest_id INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
      stage_days INTEGER NOT NULL,
      reminder_stage TEXT NOT NULL,
      scheduled_date DATE NOT NULL,
      scheduled_time TEXT NOT NULL,
      status TEXT DEFAULT 'Scheduled',
      rendered_message TEXT,
      sent_at DATETIME,
      failure_reason TEXT,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(event_id, guest_id, stage_days)
    );

    CREATE TABLE IF NOT EXISTS message_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reminder_id INTEGER REFERENCES reminders(id) ON DELETE SET NULL,
      event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
      guest_id INTEGER REFERENCES guests(id) ON DELETE SET NULL,
      recipient_name TEXT NOT NULL,
      recipient_phone TEXT NOT NULL,
      message_text TEXT NOT NULL,
      send_method TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_message_id TEXT,
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      description TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_name TEXT NOT NULL,
      phone_number TEXT,
      auth_folder TEXT NOT NULL UNIQUE,
      status TEXT DEFAULT 'DISCONNECTED',
      is_default INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS whatsapp_link_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      account_id INTEGER NOT NULL REFERENCES whatsapp_accounts(id) ON DELETE CASCADE,
      event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      phone_number TEXT,
      pairing_code TEXT,
      status TEXT DEFAULT 'PENDING',
      expires_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS system_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT DEFAULT 'INFO',
      action TEXT NOT NULL,
      details TEXT,
      ip TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS event_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      is_default INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS incoming_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_message_id TEXT UNIQUE,
      sender_phone TEXT NOT NULL,
      sender_name TEXT,
      guest_id INTEGER REFERENCES guests(id) ON DELETE SET NULL,
      message_type TEXT DEFAULT 'text',
      message_text TEXT,
      received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      is_read INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_customers_mobile ON customers(mobile);
    CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);
    CREATE INDEX IF NOT EXISTS idx_events_customer ON events(customer_id);
    CREATE INDEX IF NOT EXISTS idx_guests_mobile ON guests(mobile);
    CREATE INDEX IF NOT EXISTS idx_event_guests_event ON event_guests(event_id);
    CREATE INDEX IF NOT EXISTS idx_event_guests_guest ON event_guests(guest_id);
    CREATE INDEX IF NOT EXISTS idx_reminders_status_date ON reminders(status, scheduled_date);
    CREATE INDEX IF NOT EXISTS idx_reminders_event ON reminders(event_id);
    CREATE INDEX IF NOT EXISTS idx_reminders_guest ON reminders(guest_id);
    CREATE INDEX IF NOT EXISTS idx_history_date ON message_history(created_at);
    CREATE INDEX IF NOT EXISTS idx_link_tokens_token ON whatsapp_link_tokens(token);
  `;

  db.exec(schemaQueries);

  // Seed Default Admin User if none exists
  const userCount = db.prepare('SELECT COUNT(*) as count FROM users').get().count;
  if (userCount === 0) {
    const hash = hashPassword('admin123');
    db.prepare(`
      INSERT INTO users (username, password_hash, full_name, role)
      VALUES (?, ?, ?, ?)
    `).run('admin', hash, 'Palace Administrator', 'admin');
    console.log('[Database] Default admin user initialized: username: admin / password: admin123');
  }

  // Seed Default Settings
  const defaultSettings = [
    { key: 'business_name', value: 'THE INVITATION PALACE', description: 'Business trading name' },
    { key: 'business_tagline', value: 'Luxury Wedding & Event Stationery', description: 'Business tagline' },
    { key: 'company_logo', value: '/images/company-logo.png', description: 'Custom uploaded company logo URL' },
    { key: 'business_phone', value: '+919876543210', description: 'Business contact WhatsApp number' },
    { key: 'business_email', value: 'contact@theinvitationpalace.com', description: 'Business contact email' },
    { key: 'business_address', value: 'Royal Palace Road, M.G. Boulevard, Bangalore, Karnataka - 560001', description: 'Physical store address' },
    { key: 'default_country_code', value: '+91', description: 'Default international dial code' },
    { key: 'default_timezone', value: 'Asia/Kolkata', description: 'Application time zone' },
    { key: 'default_reminder_days', value: '7,3,1', description: 'Default reminder days before event' },
    { key: 'default_reminder_time', value: '10:00', description: 'Default reminder dispatch time (HH:MM 24h)' },
    { key: 'whatsapp_mode', value: 'manual_free', description: 'WhatsApp sending mode: manual_free (100% free) or meta_cloud_api' },
    { key: 'meta_api_enabled', value: '0', description: 'Whether automatic Meta Cloud API dispatch is enabled (0 = disabled, 1 = enabled)' },
    { key: 'meta_phone_number_id', value: '', description: 'WhatsApp Cloud API Phone Number ID' },
    { key: 'meta_waba_id', value: '', description: 'WhatsApp Business Account ID' },
    { key: 'meta_access_token', value: '', description: 'Meta Cloud API Permanent Access Token' },
    { key: 'meta_api_version', value: 'v21.0', description: 'Graph API version' },
    { key: 'meta_template_name', value: '', description: 'Approved Meta WhatsApp template name' },
    { key: 'meta_template_language', value: 'en', description: 'Approved Meta WhatsApp template language code' },
    { key: 'meta_webhook_verify_token', value: 'palace_verify_token_secure_2026', description: 'Verification token for incoming Meta webhooks' },
    { key: 'upi_id', value: '', description: 'UPI ID for generating the prepaid recharge QR scanner' },
    { key: 'upi_payee_name', value: 'THE INVITATION PALACE', description: 'Payee display name for UPI QR' },
    { key: 'meta_prepaid_balance', value: '0', description: 'Tracked prepaid Meta messaging balance in INR' },
    { key: 'meta_cost_per_message', value: '0.145', description: 'Estimated Meta cost per message in INR (e.g. 0.145 Utility / 0.86 Marketing)' },
    { key: 'auto_dispatch_enabled', value: '1', description: 'Automatically dispatch due reminders in batches via linked WhatsApp (1 = enabled, 0 = disabled)' },
    { key: 'batch_size', value: '10', description: 'Number of messages to send per automated batch' },
    { key: 'batch_interval_minutes', value: '30', description: 'Cooldown interval in minutes between batches when exceeding batch size' }
  ];

  const insertSetting = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value, description)
    VALUES (?, ?, ?)
  `);

  const seedSettingsTx = db.transaction((settings) => {
    for (const s of settings) {
      insertSetting.run(s.key, s.value, s.description);
    }
  });
  seedSettingsTx(defaultSettings);

  // Seed / Update Default Templates to match unified wedding_event_reminder format
  const unifiedTemplateText = `Hello {{guest_name}},

This is a reminder regarding the wedding invitation previously shared with you.

*Event:* {{event_name}}

*Hosted by:* {{host_name}}

*Date:* {{event_date}}

*Time:* {{event_time}}

*Venue:* {{venue_name}}, {{venue_address}}

*Digital Invitation:*
{{digital_card_link}}

We look forward to your presence.

Regards,
THE INVITATION PALACE`;

  const defaultTemplates = [
    {
      stage_days: 7,
      stage_name: '7-Day Reminder',
      template_text: unifiedTemplateText
    },
    {
      stage_days: 3,
      stage_name: '3-Day Reminder',
      template_text: unifiedTemplateText
    },
    {
      stage_days: 1,
      stage_name: '1-Day Reminder',
      template_text: unifiedTemplateText
    }
  ];

  const upsertTemplate = db.prepare(`
    INSERT INTO templates (stage_days, stage_name, template_text, is_active)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(stage_days) DO UPDATE SET
      template_text = excluded.template_text
  `);

  const seedTemplatesTx = db.transaction((templates) => {
    for (const t of templates) {
      upsertTemplate.run(t.stage_days, t.stage_name, t.template_text);
    }
  });
  seedTemplatesTx(defaultTemplates);

  // Migration: Check and add whatsapp_account_id & digital_card_link to events table if not exists
  try {
    const eventCols = db.prepare(`PRAGMA table_info(events)`).all();
    if (!eventCols.some(c => c.name === 'whatsapp_account_id')) {
      db.exec(`ALTER TABLE events ADD COLUMN whatsapp_account_id INTEGER REFERENCES whatsapp_accounts(id)`);
      console.log('[Database] Migrated events table: added whatsapp_account_id column.');
    }
    if (!eventCols.some(c => c.name === 'digital_card_link')) {
      db.exec(`ALTER TABLE events ADD COLUMN digital_card_link TEXT`);
      console.log('[Database] Migrated events table: added digital_card_link column.');
    }
  } catch (e) {
    console.error('[Database] Column migration error:', e.message);
  }

  // Seed default primary whatsapp account if none exists
  try {
    const waCount = db.prepare(`SELECT COUNT(*) as count FROM whatsapp_accounts`).get()?.count || 0;
    if (waCount === 0) {
      db.prepare(`
        INSERT INTO whatsapp_accounts (account_name, auth_folder, is_default, status)
        VALUES ('Primary Palace WhatsApp', 'default', 1, 'DISCONNECTED')
      `).run();
      console.log('[Database] Seeded default Primary WhatsApp Account.');
    }
  } catch (e) {
    console.error('[Database] WhatsApp account seed error:', e.message);
  }

  // Seed default event categories
  try {
    const insertCat = db.prepare(`
      INSERT OR IGNORE INTO event_categories (name, is_default)
      VALUES (?, 1)
    `);
    const seedCategoriesTx = db.transaction((categories) => {
      for (const cat of categories) {
        insertCat.run(cat);
      }
    });
    seedCategoriesTx(EVENT_CATEGORIES);
    db.prepare(`DELETE FROM event_categories WHERE name = 'Other' AND is_default = 1`).run();
  } catch (e) {
    console.error('[Database] Event categories seed error:', e.message);
  }

  // Normalize undeliverable (non-WhatsApp) failures to 'N/W' and re-queue transient 'fetch failed' reminders
  try {
    db.prepare(`
      UPDATE reminders
      SET status = 'N/W',
          failure_reason = 'Not on WhatsApp',
          updated_at = CURRENT_TIMESTAMP
      WHERE status = 'Failed'
        AND (failure_reason LIKE '%Undeliverable%' OR failure_reason LIKE '%131026%' OR failure_reason LIKE '%not a WhatsApp%')
    `).run();

    db.prepare(`
      UPDATE message_history
      SET status = 'N/W'
      WHERE status = 'Failed'
        AND reminder_id IN (SELECT id FROM reminders WHERE status = 'N/W')
    `).run();

    const requeued = db.prepare(`
      UPDATE reminders
      SET status = 'Ready to Send',
          failure_reason = NULL,
          updated_at = CURRENT_TIMESTAMP
      WHERE status = 'Failed'
        AND (failure_reason LIKE '%fetch failed%' OR failure_reason LIKE '%timeout%' OR failure_reason LIKE '%ETIMEDOUT%' OR failure_reason LIKE '%ECONNRESET%')
    `).run();

    if (requeued.changes > 0) {
      console.log(`[Database] Re-queued ${requeued.changes} transient failed reminder(s) for automatic retry.`);
    }
  } catch (e) {
    console.error('[Database] Reminder status normalization error:', e.message);
  }

  console.log('[Database] SQLite initialized successfully at:', DB_PATH);
}

module.exports = {
  getDb,
  initDb,
  DB_PATH,
  BACKUPS_DIR
};
