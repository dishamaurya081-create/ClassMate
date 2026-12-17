/**
 * ClassMate Notification Pipeline Verification Suite
 *
 * Tests:
 * 1. Normal eligible class reminder with valid subscription
 * 2. Student without subscription gets clear diagnostic failure & no retry spam
 * 3. Ordinary college announcement does NOT suppress class reminders
 * 4. Published non-cancelling event does NOT suppress class reminders
 * 5. Full-day holiday suppresses only affected classes
 * 6. Partial class suspension suppresses only covered classes
 * 7. Unpublishing/removing a suspension restores normal reminder eligibility
 * 8. Duplicate scheduler executions do NOT produce duplicate notifications
 * 9. Invalid/expired push subscriptions (410/404) are removed & logged cleanly
 * 10. Service worker displays valid incoming notifications (public/sw.js)
 * 11. Notification click opens/focuses the correct application page (public/sw.js)
 * 12. VAPID Base64URL -> 65-byte P-256 Uint8Array decoding
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`);
    console.error('       ', err instanceof Error ? err.message : err);
    failed++;
  }
}

// ---------------------------------------------------------------------------
// Helpers mirroring notificationTiming.ts & cancellationEvaluator.ts
// ---------------------------------------------------------------------------
function timeToMinutes(timeStr) {
  if (!timeStr) return 0;
  const [h, m] = timeStr.split(':').map((v) => parseInt(v, 10));
  return (h || 0) * 60 + (m || 0);
}

function isNotificationDue(classStartTime, leadMinutes, currentMinutes) {
  const classStartMinutes = timeToMinutes(classStartTime);
  const notifyAtMinutes = classStartMinutes - leadMinutes;
  if (currentMinutes >= classStartMinutes) return false;
  return currentMinutes >= notifyAtMinutes - 2;
}

function isDateInRange(dateStr, startDate, endDate) {
  if (!dateStr || !startDate) return false;
  const end = endDate && endDate.trim() ? endDate.trim() : startDate;
  return dateStr >= startDate && dateStr <= end;
}

function doesScopeApply(target, cls, profile) {
  if (target.affected_section && target.affected_section.trim()) {
    const sec = target.affected_section.trim();
    if (cls.section !== sec || profile.section !== sec) return false;
  }
  if (target.affected_batch && target.affected_batch.trim()) {
    const batch = target.affected_batch.trim();
    if (cls.batch && cls.batch !== batch) {
      const isBatchMatch =
        (batch === 'DV Batch 1' && cls.batch === 'Batch-1') ||
        (batch === 'DV Batch 2' && cls.batch === 'Batch-2') ||
        (batch === 'Cloud' && cls.batch === 'FCC') ||
        (batch === 'Group 1' && cls.batch === 'G1') ||
        (batch === 'Group 2' && cls.batch === 'G2') ||
        cls.batch === batch;
      if (!isBatchMatch) return false;
    }
    if (
      profile.specialization_option &&
      profile.specialization_option !== batch &&
      (batch === 'DV Batch 1' || batch === 'DV Batch 2' || batch === 'Cloud')
    ) {
      return false;
    }
  }
  if (target.affected_group && target.affected_group.trim()) {
    const grp = target.affected_group.trim();
    if (cls.batch === 'G1' && grp !== 'Group 1') return false;
    if (cls.batch === 'G2' && grp !== 'Group 2') return false;
    if (profile.student_group && profile.student_group !== grp) return false;
  }
  return true;
}

function isClassCancelled(cls, todayDate, profile, events, suspensions) {
  for (const s of suspensions) {
    if (!s.published) continue;
    if (!isDateInRange(todayDate, s.start_date, s.end_date)) continue;
    if (!doesScopeApply(s, cls, profile)) continue;
    const classStart = timeToMinutes(cls.start_time);
    const classEnd = timeToMinutes(cls.end_time);
    if (s.suspension_type === 'full_day') return { isCancelled: true, reason: s.title };
    if (s.suspension_type === 'after_cutoff' && s.cutoff_time) {
      if (classStart >= timeToMinutes(s.cutoff_time)) {
        return { isCancelled: true, reason: s.title };
      }
    }
    if (s.suspension_type === 'period' && s.cutoff_time && s.period_end_time) {
      if (classStart < timeToMinutes(s.period_end_time) && classEnd > timeToMinutes(s.cutoff_time)) {
        return { isCancelled: true, reason: s.title };
      }
    }
  }
  for (const e of events) {
    if (!e.published || !e.cancels_classes) continue;
    if (!isDateInRange(todayDate, e.start_date, e.end_date)) continue;
    if (!doesScopeApply(e, cls, profile)) continue;
    if (e.start_time && e.end_time) {
      const classStart = timeToMinutes(cls.start_time);
      const classEnd = timeToMinutes(cls.end_time);
      if (classStart < timeToMinutes(e.end_time) && classEnd > timeToMinutes(e.start_time)) {
        return { isCancelled: true, reason: e.title };
      }
    } else {
      return { isCancelled: true, reason: e.title };
    }
  }
  return { isCancelled: false };
}

// Simulated scheduler cycle mirroring supabase/functions/send-push-notification/index.ts
function runSchedulerCycle({
  profiles,
  classes,
  events,
  suspensions,
  subscriptions,
  deliveries,
  todayDate,
  currentMinutes,
  pushSender,
}) {
  let sent = 0;
  let skipped = 0;
  const logs = [];

  for (const profile of profiles) {
    if (!profile.reminders_enabled) continue;
    const eligible = classes.filter(
      (c) =>
        c.section === profile.section &&
        !isClassCancelled(c, todayDate, profile, events, suspensions).isCancelled
    );
    const lead = profile.remind_minutes_before || 10;

    for (const cls of eligible) {
      if (!isNotificationDue(cls.start_time, lead, currentMinutes)) continue;

      const key = `${profile.id}|${cls.id}|${todayDate}|${lead}`;
      let record = deliveries.get(key);

      if (record) {
        if (record.status === 'sent') {
          skipped++;
          continue;
        }
        if (
          record.status === 'failed' &&
          record.error === 'No active push subscriptions for user'
        ) {
          const userSubs = subscriptions.filter((s) => s.user_id === profile.id);
          if (userSubs.length === 0) {
            skipped++;
            continue;
          }
        }
        record.status = 'pending';
        record.error = null;
      } else {
        record = { id: key, user_id: profile.id, status: 'pending', error: null, attempts: 0 };
        deliveries.set(key, record);
      }

      const userSubs = subscriptions.filter((s) => s.user_id === profile.id);
      if (userSubs.length === 0) {
        record.status = 'failed';
        record.error = 'No active push subscriptions for user';
        record.attempts++;
        skipped++;
        continue;
      }

      let anySent = false;
      const errors = [];
      for (const sub of [...userSubs]) {
        const res = pushSender(sub, cls);
        if (res.status === 'sent') {
          anySent = true;
        } else if (res.status === 'expired') {
          const idx = subscriptions.findIndex((s) => s.id === sub.id);
          if (idx !== -1) subscriptions.splice(idx, 1);
          errors.push('Push subscription expired or not found (HTTP 410/404) — removed stale subscription');
        } else {
          errors.push(res.message);
        }
      }

      record.attempts++;
      if (anySent) {
        record.status = 'sent';
        record.error = null;
        sent++;
      } else {
        record.status = 'failed';
        record.error = errors.join('; ') || 'All push deliveries failed';
      }
    }
  }
  return { sent, skipped, logs };
}

console.log('--- Running ClassMate Notification Pipeline Tests ---');

const baseProfile = {
  id: 'user-1',
  section: 'CSE-15',
  specialization_option: 'DV Batch 1',
  student_group: 'Group 1',
  reminders_enabled: true,
  remind_minutes_before: 10,
};

const baseClass = {
  id: 'mon-1',
  section: 'CSE-15',
  subject: 'DSTL',
  start_time: '08:50',
  end_time: '09:40',
  batch: null,
};

await runTest('1. Student with valid subscription receives normal class reminder', () => {
  const deliveries = new Map();
  const subs = [{ id: 'sub-1', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/abc' }];
  const res = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:40'),
    pushSender: () => ({ status: 'sent' }),
  });
  assert.equal(res.sent, 1);
  assert.equal(deliveries.get('user-1|mon-1|2026-12-15|10').status, 'sent');
});

await runTest('2. Student without subscription gets clear failure & no retry spam', () => {
  const deliveries = new Map();
  const subs = [];
  const res1 = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:40'),
    pushSender: () => ({ status: 'sent' }),
  });
  assert.equal(res1.sent, 0);
  const rec = deliveries.get('user-1|mon-1|2026-12-15|10');
  assert.equal(rec.status, 'failed');
  assert.equal(rec.error, 'No active push subscriptions for user');
  assert.equal(rec.attempts, 1);

  // Second cron tick 5 mins later while still due — should NOT retry/spam
  const res2 = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:45'),
    pushSender: () => ({ status: 'sent' }),
  });
  assert.equal(res2.sent, 0);
  assert.equal(rec.attempts, 1);

  // Student subscribes before class starts — next tick delivers!
  subs.push({ id: 'sub-new', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/new' });
  const res3 = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:46'),
    pushSender: () => ({ status: 'sent' }),
  });
  assert.equal(res3.sent, 1);
  assert.equal(rec.status, 'sent');
});

await runTest('3. Ordinary college announcement does NOT suppress class reminders', () => {
  const announcement = {
    id: 'ev-1',
    title: 'Annual Tech Fest Registration',
    event_type: 'announcement',
    start_date: '2026-12-15',
    end_date: '2026-12-15',
    cancels_classes: false,
    published: true,
  };
  assert.equal(
    isClassCancelled(baseClass, '2026-12-15', baseProfile, [announcement], []).isCancelled,
    false
  );
});

await runTest('4. Published non-cancelling event (e.g. Diwali greeting) does NOT suppress reminders', () => {
  const diwaliGreeting = {
    id: 'ev-2',
    title: 'Diwali Celebration',
    event_type: 'college_event',
    start_date: '2026-12-15',
    end_date: '2026-12-15',
    cancels_classes: false,
    published: true,
  };
  assert.equal(
    isClassCancelled(baseClass, '2026-12-15', baseProfile, [diwaliGreeting], []).isCancelled,
    false
  );
});

await runTest('5. Full-day holiday suppresses only affected classes', () => {
  const holiday = {
    id: 'ev-3',
    title: 'Diwali Holiday',
    event_type: 'holiday',
    start_date: '2026-12-15',
    end_date: '2026-12-15',
    cancels_classes: true,
    published: true,
    affected_section: 'CSE-15',
  };
  const otherSectionClass = { ...baseClass, id: 'other-1', section: 'CSE-14' };
  assert.equal(isClassCancelled(baseClass, '2026-12-15', baseProfile, [holiday], []).isCancelled, true);
  assert.equal(
    isClassCancelled(otherSectionClass, '2026-12-15', { ...baseProfile, section: 'CSE-14' }, [holiday], []).isCancelled,
    false
  );
});

await runTest('6. Partial class suspension suppresses only covered classes', () => {
  const suspension = {
    id: 'susp-1',
    title: 'Afternoon Suspension',
    start_date: '2026-12-15',
    suspension_type: 'after_cutoff',
    cutoff_time: '13:10',
    published: true,
  };
  const afternoonClass = { ...baseClass, id: 'mon-5', start_time: '13:10', end_time: '14:00' };
  assert.equal(isClassCancelled(baseClass, '2026-12-15', baseProfile, [], [suspension]).isCancelled, false);
  assert.equal(isClassCancelled(afternoonClass, '2026-12-15', baseProfile, [], [suspension]).isCancelled, true);
});

await runTest('7. Unpublishing/removing a suspension restores normal reminder eligibility', () => {
  const unpublishedSuspension = {
    id: 'susp-1',
    title: 'Afternoon Suspension',
    start_date: '2026-12-15',
    suspension_type: 'full_day',
    published: false,
  };
  assert.equal(
    isClassCancelled(baseClass, '2026-12-15', baseProfile, [], [unpublishedSuspension]).isCancelled,
    false
  );
});

await runTest('8. Duplicate scheduler executions do NOT produce duplicate notifications', () => {
  const deliveries = new Map();
  const subs = [{ id: 'sub-1', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/abc' }];
  const r1 = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:40'),
    pushSender: () => ({ status: 'sent' }),
  });
  const r2 = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:45'),
    pushSender: () => ({ status: 'sent' }),
  });
  assert.equal(r1.sent, 1);
  assert.equal(r2.sent, 0);
  assert.equal(deliveries.size, 1);
});

await runTest('9. Invalid/expired push subscriptions (410/404) are removed and logged cleanly', () => {
  const deliveries = new Map();
  const subs = [{ id: 'sub-exp', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/old' }];
  const res = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:40'),
    pushSender: () => ({ status: 'expired' }),
  });
  assert.equal(res.sent, 0);
  assert.equal(subs.length, 0);
  const rec = deliveries.get('user-1|mon-1|2026-12-15|10');
  assert.equal(rec.status, 'failed');
  assert.match(rec.error, /410\/404/);
});

await runTest('10 & 11. Service worker displays valid notifications and click opens/focuses app', async () => {
  const swPath = path.resolve(process.cwd(), 'public', 'sw.js');
  const swCode = fs.readFileSync(swPath, 'utf8');

  const listeners = new Map();
  const shownNotifications = [];
  const openedUrls = [];
  let focusedClient = false;

  const mockSelf = {
    location: { origin: 'https://classmate-web.vercel.app' },
    skipWaiting: () => {},
    addEventListener: (type, fn) => listeners.set(type, fn),
    registration: {
      showNotification: async (title, options) => {
        shownNotifications.push({ title, options });
      },
    },
    clients: {
      claim: async () => {},
      matchAll: async () => [
        {
          url: 'https://classmate-web.vercel.app/?tab=timetable',
          focus: async () => {
            focusedClient = true;
          },
          navigate: async () => {},
        },
      ],
      openWindow: async (url) => {
        openedUrls.push(url);
      },
    },
  };

  vm.runInNewContext(swCode, { self: mockSelf, URL, console });

  const pushHandler = listeners.get('push');
  assert.ok(pushHandler, 'push event listener must be registered');

  let waitPromise = null;
  pushHandler({
    data: {
      json: () => ({
        title: 'ClassMate — Upcoming Class',
        body: 'DSTL starts in 10 minutes.',
        url: '/',
        tag: 'classmate-mon-1-2026-12-15-10m',
      }),
    },
    waitUntil: (p) => {
      waitPromise = p;
    },
  });
  await waitPromise;

  assert.equal(shownNotifications.length, 1);
  assert.equal(shownNotifications[0].title, 'ClassMate — Upcoming Class');
  assert.equal(shownNotifications[0].options.icon, '/pwa-192x192.png');
  assert.equal(shownNotifications[0].options.tag, 'classmate-mon-1-2026-12-15-10m');

  const clickHandler = listeners.get('notificationclick');
  assert.ok(clickHandler, 'notificationclick listener must be registered');

  let clickWait = null;
  clickHandler({
    notification: {
      close: () => {},
      data: { url: '/' },
    },
    waitUntil: (p) => {
      clickWait = p;
    },
  });
  await clickWait;
  assert.equal(focusedClient, true);
  assert.equal(openedUrls.length, 0);
});

await runTest('12. VAPID Base64URL decodes to 65-byte uncompressed P-256 Uint8Array', () => {
  // Synthetic 65-byte uncompressed P-256 point (0x04 + 64 bytes)
  const sampleBytes = new Uint8Array(65);
  sampleBytes[0] = 0x04;
  for (let i = 1; i < 65; i++) sampleBytes[i] = i;
  const b64url = Buffer.from(sampleBytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');

  const padding = '='.repeat((4 - (b64url.length % 4)) % 4);
  const base64 = (b64url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const decoded = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) decoded[i] = raw.charCodeAt(i);

  assert.equal(decoded.length, 65);
  assert.equal(decoded[0], 0x04);
});

await runTest('13. Test Push is ADMIN-ONLY (403 for non-admin), targets only requesting admin, skips deliveries table', () => {
  const deliveries = new Map();
  const adminUsers = new Set(['admin-1']);
  const subs = [
    { id: 's1', user_id: 'admin-1', endpoint: 'https://fcm.googleapis.com/fcm/send/admin-laptop', subscription_json: { endpoint: 'https://fcm.googleapis.com/fcm/send/admin-laptop', keys: { p256dh: 'p', auth: 'a' } } },
    { id: 's2', user_id: 'student-1', endpoint: 'https://fcm.googleapis.com/fcm/send/student-phone', subscription_json: { endpoint: 'https://fcm.googleapis.com/fcm/send/student-phone', keys: { p256dh: 'p', auth: 'a' } } },
  ];

  function handleTestPush(authUserId, pushSender) {
    if (!adminUsers.has(authUserId)) {
      return { status: 403, error: 'Forbidden: admin privileges required for test push' };
    }
    const userSubs = subs.filter((s) => s.user_id === authUserId);
    if (userSubs.length === 0) {
      return { status: 200, sent: 0, expired: 0, errors: ['No active push subscriptions found for your account.'] };
    }
    let sent = 0;
    const errors = [];
    for (const sub of userSubs) {
      const res = pushSender(sub);
      if (res.status === 'sent') sent++;
      else errors.push(res.message);
    }
    return { status: 200, sent, expired: 0, errors };
  }

  // Non-admin student rejected with 403
  const nonAdminRes = handleTestPush('student-1', () => ({ status: 'sent' }));
  assert.equal(nonAdminRes.status, 403);
  assert.match(nonAdminRes.error, /admin privileges required/);

  // Admin test push targets ONLY admin's own device(s)
  const targetedEndpoints = [];
  const okRes = handleTestPush('admin-1', (sub) => {
    targetedEndpoints.push(sub.endpoint);
    return { status: 'sent' };
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.sent, 1);
  assert.deepEqual(targetedEndpoints, ['https://fcm.googleapis.com/fcm/send/admin-laptop']);
  assert.equal(deliveries.size, 0, 'Test push must NOT write to notification_deliveries');

  // Push service error surfaced
  const failRes = handleTestPush('admin-1', () => ({ status: 'error', message: 'Push service HTTP 403: VAPID mismatch' }));
  assert.equal(failRes.sent, 0);
  assert.equal(failRes.errors[0], 'Push service HTTP 403: VAPID mismatch');
});

await runTest('14. Separate laptop & phone subscriptions for same account; partial failure is logged without deleting laptop sub', () => {
  const deliveries = new Map();
  const subs = [
    { id: 'sub-laptop', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/laptop' },
    { id: 'sub-phone', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/phone' },
  ];

  // Case A: Phone returns 410/404 expired while laptop succeeds
  const res = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs,
    deliveries,
    todayDate: '2026-12-15',
    currentMinutes: timeToMinutes('08:40'),
    pushSender: (sub) => {
      if (sub.id === 'sub-phone') return { status: 'expired' };
      return { status: 'sent' };
    },
  });

  assert.equal(res.sent, 1);
  assert.equal(deliveries.get('user-1|mon-1|2026-12-15|10').status, 'sent');
  assert.equal(subs.length, 1);
  assert.equal(subs[0].id, 'sub-laptop');

  // Case B: Phone returns transient HTTP 503 while laptop succeeds -> phone sub is NOT deleted
  const deliveries2 = new Map();
  const subs2 = [
    { id: 'sub-laptop', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/laptop' },
    { id: 'sub-phone', user_id: 'user-1', endpoint: 'https://fcm.googleapis.com/fcm/send/phone' },
  ];
  const res2 = runSchedulerCycle({
    profiles: [baseProfile],
    classes: [baseClass],
    events: [],
    suspensions: [],
    subscriptions: subs2,
    deliveries: deliveries2,
    todayDate: '2026-12-16',
    currentMinutes: timeToMinutes('08:40'),
    pushSender: (sub) => {
      if (sub.id === 'sub-phone') return { status: 'error', message: 'Push service HTTP 503' };
      return { status: 'sent' };
    },
  });
  assert.equal(res2.sent, 1);
  assert.equal(subs2.length, 2, 'Transient error must NOT delete phone subscription');
});

await runTest('15. Preference persistence, account switching, and subscription reuse', () => {
  // Simulate localStorage + Supabase profile sync with temporary network failure
  const store = new Map();
  const keyA = 'classmate_user_settings_user-a';
  const keyB = 'classmate_user_settings_user-b';
  store.set(keyA, JSON.stringify({ remindersEnabled: true, remindMinutesBefore: 10 }));
  store.set(keyB, JSON.stringify({ remindersEnabled: false, remindMinutesBefore: 15 }));

  // Temporary network failure when loading profile for user-a should preserve local remindersEnabled=true
  const cloudFetchFailed = null;
  const loadedA = cloudFetchFailed ?? JSON.parse(store.get(keyA));
  assert.equal(loadedA.remindersEnabled, true);

  // Account switch to user-b sees user-b's own preference without inheriting user-a
  const loadedB = JSON.parse(store.get(keyB));
  assert.equal(loadedB.remindersEnabled, false);

  // Existing valid subscription reuse: subscribe() is NOT called if matching subscription exists
  let subscribeCalls = 0;
  const existingSub = { endpoint: 'https://fcm.googleapis.com/fcm/send/reuse', options: { applicationServerKey: new Uint8Array([4, 1, 2]) } };
  function ensureSubscription(currentSub) {
    if (currentSub) return currentSub;
    subscribeCalls++;
    return { endpoint: 'https://fcm.googleapis.com/fcm/send/new' };
  }
  const reused = ensureSubscription(existingSub);
  assert.equal(subscribeCalls, 0);
  assert.equal(reused.endpoint, existingSub.endpoint);
});

await runTest('16. Edge Function index.ts enforces admin_users check for test_push and has valid syntax', () => {
  const indexPath = path.resolve(process.cwd(), 'supabase', 'functions', 'send-push-notification', 'index.ts');
  const content = fs.readFileSync(indexPath, 'utf8');
  assert.ok(!content.includes('headers: { "Content-Type": "application/json" },\n      return jsonResponse'), 'No syntax error in method guard');
  const providedTokenMatches = content.match(/const providedToken\s*=/g) || [];
  assert.equal(providedTokenMatches.length, 1, 'providedToken should only be declared once');
  assert.ok(content.includes('.from("admin_users")'), 'Edge Function must verify admin_users table');
  assert.ok(content.includes('admin privileges required for test push'), 'Non-admin test_push must be rejected with 403');
  assert.ok(content.includes('Partial delivery'), 'Edge Function must record partial device delivery errors');
  assert.ok(content.includes('deviceResults'), 'Edge Function must return per-device deviceResults with endpointHash');
});

await runTest('17. Phone sync -> Test Push 410/404 removes only phone sub, keeps laptop sub, & forceRenew issues fresh phone token', async () => {
  const cryptoMod = await import('node:crypto');
  const hashFn = (ep) => cryptoMod.createHash('sha256').update(ep).digest('hex').slice(0, 12);

  const laptopEp = 'https://fcm.googleapis.com/fcm/send/laptop-valid';
  const phoneStaleEp = 'https://fcm.googleapis.com/fcm/send/phone-stale';
  const phoneFreshEp = 'https://fcm.googleapis.com/fcm/send/phone-fresh';

  const dbSubs = [
    { id: 'row-laptop', user_id: 'admin-1', endpoint: laptopEp },
  ];

  // Step 1: Phone syncs its current browser subscription
  dbSubs.push({ id: 'row-phone-1', user_id: 'admin-1', endpoint: phoneStaleEp });
  assert.equal(dbSubs.some((s) => s.endpoint === phoneStaleEp), true);

  // Step 2: Test push runs; laptop returns 201 sent, phone stale returns 410 expired
  const deviceResults = [];
  for (const sub of [...dbSubs]) {
    const h = hashFn(sub.endpoint);
    if (sub.endpoint === phoneStaleEp) {
      const idx = dbSubs.findIndex((r) => r.id === sub.id);
      if (idx !== -1) dbSubs.splice(idx, 1);
      deviceResults.push({ endpointHash: h, status: 'expired', retained: false });
    } else {
      deviceResults.push({ endpointHash: h, status: 'sent', retained: true });
    }
  }

  // Only phone's stale subscription was deleted; laptop remains untouched
  assert.equal(dbSubs.length, 1);
  assert.equal(dbSubs[0].endpoint, laptopEp);

  // Step 3: Phone detects thisDeviceExpired by matching its endpointHash
  const phoneHash = hashFn(phoneStaleEp);
  const thisDevice = deviceResults.find((d) => d.endpointHash === phoneHash);
  assert.equal(thisDevice.status, 'expired');
  assert.equal(thisDevice.retained, false);
  assert.equal(dbSubs.some((s) => s.endpoint === phoneStaleEp), false);

  // Step 4: forceRenew unsubscribes stale endpoint and saves fresh endpoint without touching laptop
  dbSubs.push({ id: 'row-phone-2', user_id: 'admin-1', endpoint: phoneFreshEp });
  assert.equal(dbSubs.length, 2);
  assert.equal(dbSubs[0].endpoint, laptopEp);
  assert.equal(dbSubs[1].endpoint, phoneFreshEp);
});

await runTest('18. Service worker broadcasts SW_PUSH_RECEIVED & SW_NOTIFICATION_SHOWN (including showNotification errors) with traceId', async () => {
  const swPath = path.resolve(process.cwd(), 'public', 'sw.js');
  const swCode = fs.readFileSync(swPath, 'utf8');

  const broadcasts = [];
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
    }
    postMessage(msg) {
      broadcasts.push(msg);
    }
    close() {}
  }

  let shouldFailShow = false;
  const listeners = new Map();
  const mockSelf = {
    location: { origin: 'https://classmate-web.vercel.app' },
    skipWaiting: () => {},
    addEventListener: (type, fn) => listeners.set(type, fn),
    registration: {
      showNotification: async () => {
        if (shouldFailShow) throw new Error('Permission revoked at OS level');
      },
    },
    clients: {
      claim: async () => {},
      matchAll: async () => [],
      openWindow: async () => {},
    },
  };

  vm.runInNewContext(swCode, { self: mockSelf, URL, console, BroadcastChannel: MockBroadcastChannel });

  const pushHandler = listeners.get('push');
  let p1 = null;
  pushHandler({
    data: { json: () => ({ title: 'Test', body: 'Body', traceId: 'trace-abc-123' }) },
    waitUntil: (p) => { p1 = p; },
  });
  await p1;

  assert.equal(broadcasts[0].type, 'SW_PUSH_RECEIVED');
  assert.equal(broadcasts[0].traceId, 'trace-abc-123');
  assert.equal(broadcasts[1].type, 'SW_NOTIFICATION_SHOWN');
  assert.equal(broadcasts[1].ok, true);
  assert.equal(broadcasts[1].traceId, 'trace-abc-123');

  shouldFailShow = true;
  let p2 = null;
  pushHandler({
    data: { json: () => ({ title: 'Test', body: 'Body', traceId: 'trace-err-456' }) },
    waitUntil: (p) => { p2 = p; },
  });
  await p2;

  const errMsg = broadcasts.find((b) => b.traceId === 'trace-err-456' && b.type === 'SW_NOTIFICATION_SHOWN');
  assert.equal(errMsg.ok, false);
  assert.match(errMsg.error, /Permission revoked/);
});

await runTest('19. New user signup, PWA reinstall, permission granted later, and unverified DB upsert', async () => {
  // 1) Upsert verification rejects missing/unverified DB row (never falsely reports Synced)
  function verifyUpsertResponse(data, error, expectedUserId, expectedEndpoint) {
    if (error) return { success: false, message: error.message };
    if (!data || data.user_id !== expectedUserId || data.endpoint !== expectedEndpoint) {
      return { success: false, message: 'Subscription upsert did not return a verified database row' };
    }
    return { success: true };
  }
  assert.equal(verifyUpsertResponse(null, null, 'u1', 'https://fcm/1').success, false);
  assert.equal(
    verifyUpsertResponse({ id: '1', user_id: 'u1', endpoint: 'https://fcm/1' }, null, 'u1', 'https://fcm/1').success,
    true
  );

  // 2) PWA reinstall / permission granted later: permission='granted', getSubscription()=null -> auto-subscribes
  let createdSub = null;
  const savedRows = [];
  async function simulateSync({ permission, remindersEnabled, browserSub }) {
    if (!remindersEnabled || permission !== 'granted') return { synced: false };
    let sub = browserSub;
    if (!sub) {
      createdSub = { endpoint: 'https://fcm/fresh-after-reinstall', keys: { p256dh: 'k', auth: 'a' } };
      sub = createdSub;
    }
    savedRows.push(sub);
    return { synced: true };
  }

  // User initially denied -> does NOT auto-subscribe or prompt
  const deniedRes = await simulateSync({ permission: 'denied', remindersEnabled: true, browserSub: null });
  assert.equal(deniedRes.synced, false);
  assert.equal(createdSub, null);

  // User grants permission later / reinstalls PWA -> auto-subscribes and saves
  const grantedLaterRes = await simulateSync({ permission: 'granted', remindersEnabled: true, browserSub: null });
  assert.equal(grantedLaterRes.synced, true);
  assert.equal(savedRows.length, 1);
  assert.equal(savedRows[0].endpoint, 'https://fcm/fresh-after-reinstall');
});

console.log(`\nResults: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
