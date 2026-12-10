/**
 * Reminder Management Service
 * Calculates reminder schedules, manages stage dates, handles event reschedules and cancellations.
 * THE INVITATION PALACE
 */

const { getDb } = require('../config/db');
const { renderTemplate, calculateDaysLeft } = require('./templateEngine');
const { REMINDER_STATUSES } = require('../config/constants');

/**
 * Calculate scheduled date given an event date (YYYY-MM-DD) and days before.
 * e.g., '2026-12-20' minus 7 days -> '2026-12-13'
 */
function calculateScheduledDate(eventDateStr, daysBefore) {
  const [year, month, day] = eventDateStr.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCDate(d.getUTCDate() - parseInt(daysBefore, 10));
  return d.toISOString().split('T')[0];
}

/**
 * Build daily countdown stage list from today (setup day) down to event day (0).
 * e.g., if event is 4 days away -> [4, 3, 2, 1, 0]
 */
function getDailyStageDaysList(eventDateStr, todayStr) {
  const diffDays = calculateDaysLeft(eventDateStr, todayStr);
  if (diffDays === null) return [0];
  const stages = [];
  for (let d = diffDays; d >= 0; d--) {
    stages.push(d);
  }
  return stages;
}

function formatStageName(days) {
  if (days === 0) return 'Event Day Reminder';
  if (days === 1) return '1-Day Reminder';
  return `${days}-Day Reminder`;
}

/**
 * Generate reminders for a specific event and all its consenting guests.
 * 
 * @param {number} eventId 
 */
function generateRemindersForEvent(eventId) {
  const db = getDb();

  // Fetch event details
  const event = db.prepare(`
    SELECT e.*, c.full_name as customer_name
    FROM events e
    JOIN customers c ON e.customer_id = c.id
    WHERE e.id = ?
  `).get(eventId);

  if (!event || event.status === 'Cancelled') {
    return { count: 0 };
  }

  const businessNameSetting = db.prepare(`SELECT value FROM settings WHERE key = 'business_name'`).get()?.value || 'THE INVITATION PALACE';
  const defaultTimezone = db.prepare(`SELECT value FROM settings WHERE key = 'default_timezone'`).get()?.value || 'Asia/Kolkata';

  const now = new Date();
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: defaultTimezone }).format(now);
  const currentTimeStr = new Intl.DateTimeFormat('en-GB', { 
    timeZone: defaultTimezone, 
    hour: '2-digit', 
    minute: '2-digit', 
    hour12: false 
  }).format(now);

  // Automatic daily countdown from setup day to event day, or explicit list if provided (e.g. "7,3,1")
  const rawReminderDays = (event.reminder_days || '').trim().toLowerCase();
  const stageDaysList = (!rawReminderDays || rawReminderDays === 'auto')
    ? getDailyStageDaysList(event.event_date, todayStr)
    : rawReminderDays
        .split(',')
        .map(s => parseInt(s.trim(), 10))
        .filter(n => !isNaN(n));

  // Fetch all templates
  const templates = db.prepare(`
    SELECT stage_days, stage_name, template_text
    FROM templates
    WHERE is_active = 1
  `).all();

  const templateMap = {};
  templates.forEach(t => {
    templateMap[t.stage_days] = t;
  });

  // Fetch all guests linked to this event who have consent
  const guests = db.prepare(`
    SELECT g.*
    FROM guests g
    JOIN event_guests eg ON eg.guest_id = g.id
    WHERE eg.event_id = ? AND g.consent_status = 1
  `).all(eventId);

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO reminders (
      event_id, guest_id, stage_days, reminder_stage,
      scheduled_date, scheduled_time, status, rendered_message, failure_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let createdCount = 0;

  const tx = db.transaction(() => {
    for (const guest of guests) {
      for (const days of stageDaysList) {
        const scheduledDate = calculateScheduledDate(event.event_date, days);
        const scheduledTime = event.reminder_time || '10:00';
        const stageName = formatStageName(days);

        // Determine accurate status based strictly on target scheduled date & time:
        let initialStatus = REMINDER_STATUSES.SCHEDULED;
        let failureReason = null;

        if (scheduledDate < todayStr) {
          // If the reminder date already passed before this guest/event was created,
          // do NOT queue or spam the guest with obsolete past reminders ("in 7 days" when event is tomorrow).
          // Mark as Skipped so the schedule history is cleanly preserved without immediate false delivery.
          initialStatus = REMINDER_STATUSES.SKIPPED;
          failureReason = 'Stage date already passed prior to registration';
        } else if (scheduledDate === todayStr) {
          // Scheduled for today: only mark Ready to Send if the scheduled time has arrived!
          if (scheduledTime <= currentTimeStr) {
            initialStatus = REMINDER_STATUSES.READY_TO_SEND;
          } else {
            initialStatus = REMINDER_STATUSES.SCHEDULED;
          }
        } else {
          // Future scheduled date: strictly Scheduled for the future target date and time!
          initialStatus = REMINDER_STATUSES.SCHEDULED;
        }

        // Check if reminder already exists
        const existing = db.prepare(`
          SELECT id, status FROM reminders
          WHERE event_id = ? AND guest_id = ? AND stage_days = ?
        `).get(eventId, guest.id, days);

        if (existing) {
          // If already sent or cancelled, don't overwrite
          continue;
        }

        // Get matching template or fallback
        const template = templateMap[days] || templateMap[7] || {
          template_text: `{{time_greeting}} {{guest_name}},\n\nCountdown: {{days_left_text}}\n\nFriendly reminder regarding {{event_name}} on {{event_date}} at {{venue_name}}.\n\nRegards,\n{{business_name}}`
        };

        const context = {
          guest_name: guest.full_name,
          event_name: event.event_name,
          host_name: event.host_name,
          event_date: event.event_date,
          event_time: event.event_time,
          venue_name: event.venue_name,
          venue_address: event.venue_address,
          maps_link: event.maps_link,
          digital_card_link: event.digital_card_link,
          business_name: businessNameSetting,
          timeZone: defaultTimezone,
          days_left: days,
          scheduled_date: scheduledDate
        };

        const rendered = renderTemplate(template.template_text, context);

        const res = insertStmt.run(
          eventId,
          guest.id,
          days,
          stageName,
          scheduledDate,
          scheduledTime,
          initialStatus,
          rendered,
          failureReason
        );

        if (res.changes > 0) createdCount++;
      }
    }
  });

  tx();

  return { count: createdCount };
}

/**
 * Handle event date or time changes:
 * Automatically recalculate pending / scheduled reminders without touching sent ones!
 */
function handleEventReschedule(eventId, newEventDate, newEventTime) {
  const db = getDb();
  
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
  if (!event) return;

  const pendingReminders = db.prepare(`
    SELECT r.*, g.full_name as guest_name
    FROM reminders r
    JOIN guests g ON r.guest_id = g.id
    WHERE r.event_id = ? AND r.status IN ('Scheduled', 'Pending', 'Ready to Send', 'Awaiting WhatsApp')
  `).all(eventId);

  const businessNameSetting = db.prepare(`SELECT value FROM settings WHERE key = 'business_name'`).get()?.value || 'THE INVITATION PALACE';
  const defaultTimezone = db.prepare(`SELECT value FROM settings WHERE key = 'default_timezone'`).get()?.value || 'Asia/Kolkata';

  // Fetch templates
  const templates = db.prepare('SELECT stage_days, template_text FROM templates WHERE is_active = 1').all();
  const templateMap = {};
  templates.forEach(t => { templateMap[t.stage_days] = t.template_text; });

  const now = new Date();
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: defaultTimezone }).format(now);
  const currentTimeStr = new Intl.DateTimeFormat('en-GB', { 
    timeZone: defaultTimezone, 
    hour: '2-digit', 
    minute: '2-digit', 
    hour12: false 
  }).format(now);

  const updateStmt = db.prepare(`
    UPDATE reminders
    SET scheduled_date = ?,
        scheduled_time = ?,
        rendered_message = ?,
        status = ?,
        failure_reason = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);

  const tx = db.transaction(() => {
    for (const rem of pendingReminders) {
      const newScheduledDate = calculateScheduledDate(newEventDate, rem.stage_days);
      const scheduledTime = newEventTime || event.reminder_time || '10:00';

      let targetStatus = REMINDER_STATUSES.SCHEDULED;
      let reason = null;

      if (newScheduledDate < todayStr) {
        targetStatus = REMINDER_STATUSES.SKIPPED;
        reason = 'Stage date passed after rescheduling';
      } else if (newScheduledDate === todayStr) {
        targetStatus = (scheduledTime <= currentTimeStr) ? REMINDER_STATUSES.READY_TO_SEND : REMINDER_STATUSES.SCHEDULED;
      } else {
        targetStatus = REMINDER_STATUSES.SCHEDULED;
      }

      const templateText = templateMap[rem.stage_days] || templateMap[7] || rem.rendered_message;

      const context = {
        guest_name: rem.guest_name,
        event_name: event.event_name,
        host_name: event.host_name,
        event_date: newEventDate,
        event_time: newEventTime || event.event_time,
        venue_name: event.venue_name,
        venue_address: event.venue_address,
        maps_link: event.maps_link,
        digital_card_link: event.digital_card_link,
        business_name: businessNameSetting,
        timeZone: defaultTimezone,
        days_left: rem.stage_days,
        scheduled_date: newScheduledDate
      };

      const updatedRendered = renderTemplate(templateText, context);

      updateStmt.run(newScheduledDate, scheduledTime, updatedRendered, targetStatus, reason, rem.id);
    }
  });

  tx();
}

/**
 * Refresh rendered message for all pending reminders of an event
 * (e.g. when venue, host name, or digital card link is updated)
 */
function refreshEventReminders(eventId) {
  const db = getDb();
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
  if (!event) return;

  const pendingReminders = db.prepare(`
    SELECT r.*, g.full_name as guest_name
    FROM reminders r
    JOIN guests g ON r.guest_id = g.id
    WHERE r.event_id = ? AND r.status IN ('Scheduled', 'Pending', 'Ready to Send', 'Awaiting WhatsApp')
  `).all(eventId);

  if (pendingReminders.length === 0) return;

  const businessNameSetting = db.prepare(`SELECT value FROM settings WHERE key = 'business_name'`).get()?.value || 'THE INVITATION PALACE';
  const defaultTimezone = db.prepare(`SELECT value FROM settings WHERE key = 'default_timezone'`).get()?.value || 'Asia/Kolkata';

  const templates = db.prepare('SELECT stage_days, template_text FROM templates WHERE is_active = 1').all();
  const templateMap = {};
  templates.forEach(t => { templateMap[t.stage_days] = t.template_text; });

  const updateStmt = db.prepare(`
    UPDATE reminders
    SET rendered_message = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);

  const tx = db.transaction(() => {
    for (const rem of pendingReminders) {
      const templateText = templateMap[rem.stage_days] || templateMap[7] || rem.rendered_message;
      const context = {
        guest_name: rem.guest_name,
        event_name: event.event_name,
        host_name: event.host_name,
        event_date: event.event_date,
        event_time: event.event_time,
        venue_name: event.venue_name,
        venue_address: event.venue_address,
        maps_link: event.maps_link,
        digital_card_link: event.digital_card_link,
        business_name: businessNameSetting,
        timeZone: defaultTimezone,
        days_left: rem.stage_days,
        scheduled_date: rem.scheduled_date
      };
      const updatedRendered = renderTemplate(templateText, context);
      updateStmt.run(updatedRendered, rem.id);
    }
  });

  tx();
}

/**
 * Handle event cancellation:
 * Mark all pending reminders as Cancelled.
 */
function handleEventCancellation(eventId) {
  const db = getDb();
  db.prepare(`
    UPDATE reminders
    SET status = 'Cancelled',
        notes = 'Event was cancelled by administrator',
        updated_at = CURRENT_TIMESTAMP
    WHERE event_id = ? AND status IN ('Scheduled', 'Pending', 'Ready to Send', 'Awaiting WhatsApp')
  `).run(eventId);
}

module.exports = {
  calculateScheduledDate,
  generateRemindersForEvent,
  handleEventReschedule,
  refreshEventReminders,
  handleEventCancellation
};
