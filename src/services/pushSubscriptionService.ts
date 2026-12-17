/**
 * ClassMate Phase 3C — Push Subscription Service
 *
 * Responsibilities:
 *  - Register/retrieve the service worker
 *  - Check Web Push support
 *  - Subscribe the current browser/device (requires granted Notification permission)
 *  - Serialize the PushSubscription to a safe JSON object
 *  - Save / retrieve / delete the subscription via Supabase (push_subscriptions table)
 *
 * Security rules:
 *  - VAPID private key is NEVER used here (frontend only uses the public key)
 *  - Supabase RLS enforces user-isolation; we do not pass another user ID
 *  - The service role key is never present in this file
 */

import { supabase, isSupabaseConfigured } from './supabaseClient';
import { isValidUuid } from './supabaseProfileService';
import type {
  SerializedPushSubscription,
  PushSubscriptionRecord,
  PushSubscriptionResult,
  PushSubscriptionStatus,
} from '../types/webPush';

// ---------------------------------------------------------------------------
// VAPID public key — safe to expose in frontend code.
// Loaded from VITE_VAPID_PUBLIC_KEY env var.
// The private key is NEVER here; it lives in server-side secrets only.
// ---------------------------------------------------------------------------
const VAPID_PUBLIC_KEY = (import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();

const SW_PATH = '/sw.js';

/**
 * Converts a Base64 URL-safe string to a Uint8Array (BufferSource)
 * as required by PushManager.subscribe({ applicationServerKey }).
 */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const trimmed = base64String.trim();
  const padding = '='.repeat((4 - (trimmed.length % 4)) % 4);
  const base64 = (trimmed + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

/**
 * Validates that a decoded VAPID public key is an uncompressed P-256 point (65 bytes, 0x04 prefix).
 */
export function isValidVapidPublicKey(base64String: string): boolean {
  if (!base64String || !base64String.trim()) return false;
  try {
    const bytes = urlBase64ToUint8Array(base64String);
    return bytes.length === 65 && bytes[0] === 0x04;
  } catch {
    return false;
  }
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function formatSafeEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return 'unknown-origin';
  }
}

/**
 * Computes a short, non-reversible SHA-256 hash (12 hex chars) of a push endpoint
 * for safe device-level diagnostics without exposing the secret endpoint URL.
 */
export async function hashEndpoint(endpoint: string): Promise<string> {
  if (!endpoint) return '';
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const data = new TextEncoder().encode(endpoint);
    const digest = await crypto.subtle.digest('SHA-256', data);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < 6; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
  return `len-${endpoint.length}`;
}

// ---------------------------------------------------------------------------
// Support checks
// ---------------------------------------------------------------------------

/**
 * Returns true if the browser supports service workers and Web Push API.
 */
export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/**
 * Returns true if a VAPID public key has been configured.
 */
export function isVapidConfigured(): boolean {
  return isValidVapidPublicKey(VAPID_PUBLIC_KEY);
}

// ---------------------------------------------------------------------------
// Service Worker Registration
// ---------------------------------------------------------------------------

/**
 * Registers the ClassMate service worker at /sw.js.
 * Safe to call multiple times — returns the existing registration if already active.
 */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }

  try {
    const registration = await navigator.serviceWorker.register(SW_PATH, {
      scope: '/',
    });
    registration.update().catch(() => {/* ignore background update check */});
    return registration;
  } catch (err) {
    console.warn('ClassMate: Service worker registration failed:', err);
    return null;
  }
}

/**
 * Retrieves the existing service worker registration, if any.
 */
export async function getServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration(SW_PATH);
    if (registration) return registration;
    return (await navigator.serviceWorker.getRegistration()) ?? null;
  } catch {
    return null;
  }
}

/**
 * Ensures the service worker is registered and active before PushManager calls.
 */
async function getReadyServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }

  let registration = await getServiceWorkerRegistration();
  if (!registration) {
    registration = await registerServiceWorker();
  }
  if (!registration) return null;

  if (registration.active) {
    return registration;
  }

  try {
    const ready = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    return ready ?? registration;
  } catch {
    return registration;
  }
}

// ---------------------------------------------------------------------------
// Subscription serialization
// ---------------------------------------------------------------------------

/**
 * Converts a browser PushSubscription to a plain serialisable object.
 * Returns null if the subscription does not contain the required keys.
 */
export function serializePushSubscription(
  subscription: PushSubscription
): SerializedPushSubscription | null {
  try {
    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys || !json.keys['p256dh'] || !json.keys['auth']) {
      return null;
    }
    return {
      endpoint: json.endpoint,
      keys: {
        p256dh: json.keys['p256dh'],
        auth: json.keys['auth'],
      },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Subscribe / Unsubscribe (browser-side)
// ---------------------------------------------------------------------------

/**
 * Subscribes the current browser to Web Push using the configured VAPID public key.
 * Requires:
 *  - Notification permission = 'granted'
 *  - A registered service worker
 *  - VAPID_PUBLIC_KEY configured
 *
 * Does NOT automatically request Notification permission.
 */
export async function subscribeToWebPush(): Promise<PushSubscriptionResult> {
  if (!isWebPushSupported()) {
    return { success: false, message: 'Web Push is not supported on this browser.', subscription: null };
  }

  if (Notification.permission !== 'granted') {
    return {
      success: false,
      message: 'Browser notification permission is required before subscribing to push notifications.',
      subscription: null,
    };
  }

  if (!isVapidConfigured()) {
    return {
      success: false,
      message: 'Push notifications are not yet configured (VAPID key missing or invalid). Please check back later.',
      subscription: null,
    };
  }

  const registration = await getReadyServiceWorkerRegistration();
  if (!registration) {
    return { success: false, message: 'Service worker could not be registered.', subscription: null };
  }

  try {
    const applicationServerKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
    let subscription = await registration.pushManager.getSubscription();

    if (subscription) {
      const existingKeyBuf = subscription.options?.applicationServerKey;
      const keyMatches = existingKeyBuf
        ? uint8ArraysEqual(new Uint8Array(existingKeyBuf), applicationServerKey)
        : true;

      if (!keyMatches) {
        console.info('ClassMate: Existing push subscription uses a different VAPID key; refreshing.');
        await subscription.unsubscribe();
        subscription = null;
      }
    }

    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      console.info(
        'ClassMate: Created push subscription for origin:',
        formatSafeEndpointHost(subscription.endpoint)
      );
    }

    const serialized = serializePushSubscription(subscription);
    if (!serialized) {
      return { success: false, message: 'Failed to read push subscription keys.', subscription: null };
    }

    return { success: true, message: 'Push subscription ready.', subscription: serialized };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.warn('ClassMate: Push subscription failed:', err);
    return { success: false, message: `Subscription failed: ${msg}`, subscription: null };
  }
}

/**
 * Unsubscribes the current browser from Web Push.
 */
export async function unsubscribeFromWebPush(): Promise<{ success: boolean; message: string }> {
  if (!isWebPushSupported()) {
    return { success: false, message: 'Web Push not supported.' };
  }

  const registration = await getServiceWorkerRegistration();
  if (!registration) {
    return { success: true, message: 'No active service worker registration found.' };
  }

  try {
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      return { success: true, message: 'No active push subscription found.' };
    }
    await subscription.unsubscribe();
    return { success: true, message: 'Unsubscribed from push notifications.' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return { success: false, message: `Unsubscribe failed: ${msg}` };
  }
}

/**
 * Returns the current active PushSubscription (serialized), or null if none.
 */
export async function getCurrentPushSubscription(): Promise<SerializedPushSubscription | null> {
  if (!isWebPushSupported()) return null;

  const registration = await getReadyServiceWorkerRegistration();
  if (!registration) return null;

  try {
    const sub = await registration.pushManager.getSubscription();
    if (!sub) return null;
    return serializePushSubscription(sub);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Supabase — Push Subscription CRUD
// ---------------------------------------------------------------------------

/**
 * Saves or updates the user's push subscription in Supabase.
 * Uses upsert on (user_id, endpoint) via the unique constraint.
 * RLS ensures the user can only write their own row.
 */
export async function savePushSubscriptionToSupabase(
  userId: string,
  subscription: SerializedPushSubscription
): Promise<{ success: boolean; message: string }> {
  if (!isSupabaseConfigured) {
    return { success: false, message: 'Supabase is not configured.' };
  }
  if (!userId || !isValidUuid(userId)) {
    return { success: false, message: 'Invalid user ID.' };
  }

  try {
    const { data, error } = await supabase
      .from('push_subscriptions')
      .upsert(
        {
          user_id: userId,
          endpoint: subscription.endpoint,
          subscription_json: subscription,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,endpoint' }
      )
      .select('id, user_id, endpoint, updated_at')
      .maybeSingle();

    if (error) {
      console.warn('ClassMate: savePushSubscription error:', error.message);
      return { success: false, message: `Could not save subscription: ${error.message}` };
    }

    if (!data || data.endpoint !== subscription.endpoint || data.user_id !== userId) {
      return {
        success: false,
        message: 'Subscription upsert did not return a verified database row (check session or RLS).',
      };
    }

    return { success: true, message: 'Push subscription saved and verified in Supabase.' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return { success: false, message: `Supabase error: ${msg}` };
  }
}

/**
 * Retrieves the most recent push subscription for the authenticated user.
 */
export async function getPushSubscriptionFromSupabase(
  userId: string
): Promise<PushSubscriptionRecord | null> {
  if (!isSupabaseConfigured || !userId || !isValidUuid(userId)) return null;

  try {
    const { data, error } = await supabase
      .from('push_subscriptions')
      .select('*')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.warn('ClassMate: getPushSubscription error:', error.message);
      return null;
    }

    return data as PushSubscriptionRecord | null;
  } catch {
    return null;
  }
}

/**
 * Deletes the push subscription for the user from Supabase.
 * When endpoint is provided, removes only that device's subscription.
 */
export async function deletePushSubscriptionFromSupabase(
  userId: string,
  endpoint?: string
): Promise<{ success: boolean; message: string }> {
  if (!isSupabaseConfigured) {
    return { success: false, message: 'Supabase is not configured.' };
  }
  if (!userId || !isValidUuid(userId)) {
    return { success: false, message: 'Invalid user ID.' };
  }

  try {
    let query = supabase
      .from('push_subscriptions')
      .delete()
      .eq('user_id', userId);

    if (endpoint) {
      query = query.eq('endpoint', endpoint);
    }

    const { error } = await query;

    if (error) {
      console.warn('ClassMate: deletePushSubscription error:', error.message);
      return { success: false, message: `Could not delete subscription: ${error.message}` };
    }

    return { success: true, message: 'Push subscription removed from Supabase.' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return { success: false, message: `Supabase error: ${msg}` };
  }
}

/**
 * Restores/syncs the browser's PushSubscription to Supabase for the currently
 * authenticated user. When Notification.permission is already 'granted' and
 * reminders are enabled, automatically creates or repairs a missing/mismatched
 * PushSubscription (never prompts for permission).
 */
export async function syncExistingPushSubscriptionToSupabase(
  userId: string,
  remindersEnabled = true
): Promise<{ synced: boolean; reason: string }> {
  if (!isSupabaseConfigured || !userId || !isValidUuid(userId)) {
    return { synced: false, reason: 'not_configured_or_invalid_user' };
  }
  if (!remindersEnabled) {
    return { synced: false, reason: 'reminders_disabled' };
  }
  if (!isWebPushSupported() || Notification.permission !== 'granted' || !isVapidConfigured()) {
    return { synced: false, reason: 'push_not_ready' };
  }

  const registration = await getReadyServiceWorkerRegistration();
  if (!registration) {
    return { synced: false, reason: 'no_sw_registration' };
  }

  try {
    let serialized: SerializedPushSubscription | null = null;
    const browserSub = await registration.pushManager.getSubscription();

    if (browserSub) {
      const expectedKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
      const existingKeyBuf = browserSub.options?.applicationServerKey;
      const keyMatches = existingKeyBuf
        ? uint8ArraysEqual(new Uint8Array(existingKeyBuf), expectedKey)
        : true;

      if (keyMatches) {
        serialized = serializePushSubscription(browserSub);
      } else {
        console.warn('ClassMate: Browser push subscription VAPID key mismatch detected; renewing.');
        await deletePushSubscriptionFromSupabase(userId, browserSub.endpoint);
        await browserSub.unsubscribe();
      }
    }

    // If no valid browser subscription exists yet (e.g. PWA reinstalled or permission granted later),
    // create one now since Notification.permission is already 'granted'.
    if (!serialized) {
      const subRes = await subscribeToWebPush();
      if (!subRes.success || !subRes.subscription) {
        return { synced: false, reason: subRes.message };
      }
      serialized = subRes.subscription;
    }

    const saveResult = await savePushSubscriptionToSupabase(userId, serialized);
    if (saveResult.success) {
      console.info(
        'ClassMate: Verified & synced push subscription for user',
        userId.slice(0, 8),
        'origin:',
        formatSafeEndpointHost(serialized.endpoint)
      );
      return { synced: true, reason: 'synced' };
    }

    return { synced: false, reason: saveResult.message };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.warn('ClassMate: Failed to sync push subscription:', msg);
    return { synced: false, reason: msg };
  }
}

// ---------------------------------------------------------------------------
// Status helper
// ---------------------------------------------------------------------------

/**
 * Determines the current push subscription status for UI rendering.
 * Does NOT make any network calls (reads browser state only).
 */
export async function getPushSubscriptionStatus(): Promise<PushSubscriptionStatus> {
  if (!isWebPushSupported()) return 'unsupported';

  const permission = Notification.permission;
  if (permission === 'denied') return 'permission_denied';
  if (permission === 'default') return 'permission_required';

  const sub = await getCurrentPushSubscription();
  return sub ? 'subscribed' : 'not_subscribed';
}

// ---------------------------------------------------------------------------
// Admin Notification Diagnostics & Safe Test Push
// ---------------------------------------------------------------------------

export interface PushNotificationDiagnostics {
  serviceWorkerStatus: 'unsupported' | 'not_registered' | 'installing' | 'waiting' | 'active';
  subscriptionState: 'active' | 'missing' | 'invalid';
  currentEndpointHash: string | null;
  cloudSyncStatus: 'synced' | 'not_synced' | 'offline_or_error' | 'no_device_subscription';
  deviceCountForUser: number | null;
  lastSubscriptionUpdatedAt: string | null;
  lastSuccessfulPushAt: string | null;
  lastDeliveryStatus: 'pending' | 'sent' | 'failed' | null;
  lastDeliveryAt: string | null;
  latestDeliveryError: string | null;
  latestDeliveryErrorAt: string | null;
}

/**
 * Fetches safe, user-scoped diagnostic information via RLS (no service-role key).
 */
export async function getPushNotificationDiagnostics(
  userId: string
): Promise<PushNotificationDiagnostics> {
  let serviceWorkerStatus: PushNotificationDiagnostics['serviceWorkerStatus'] = 'unsupported';
  let subscriptionState: PushNotificationDiagnostics['subscriptionState'] = 'missing';
  let currentEndpoint: string | null = null;

  if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
    const reg = await getReadyServiceWorkerRegistration();
    if (!reg) {
      serviceWorkerStatus = 'not_registered';
    } else if (reg.active) {
      serviceWorkerStatus = 'active';
    } else if (reg.waiting) {
      serviceWorkerStatus = 'waiting';
    } else if (reg.installing) {
      serviceWorkerStatus = 'installing';
    } else {
      serviceWorkerStatus = 'not_registered';
    }

    if (reg && 'PushManager' in window) {
      try {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          const serialized = serializePushSubscription(sub);
          if (!serialized) {
            subscriptionState = 'invalid';
          } else if (isVapidConfigured() && sub.options?.applicationServerKey) {
            const expected = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
            const matches = uint8ArraysEqual(new Uint8Array(sub.options.applicationServerKey), expected);
            subscriptionState = matches ? 'active' : 'invalid';
            if (matches) {
              currentEndpoint = serialized.endpoint;
            }
          } else {
            subscriptionState = 'active';
            currentEndpoint = serialized.endpoint;
          }
        }
      } catch {
        subscriptionState = 'invalid';
      }
    }
  }

  let cloudSyncStatus: PushNotificationDiagnostics['cloudSyncStatus'] =
    currentEndpoint ? 'offline_or_error' : 'no_device_subscription';
  let deviceCountForUser: number | null = null;
  let lastSubscriptionUpdatedAt: string | null = null;
  let lastSuccessfulPushAt: string | null = null;
  let lastDeliveryStatus: PushNotificationDiagnostics['lastDeliveryStatus'] = null;
  let lastDeliveryAt: string | null = null;
  let latestDeliveryError: string | null = null;
  let latestDeliveryErrorAt: string | null = null;

  if (isSupabaseConfigured && userId && isValidUuid(userId)) {
    try {
      const [allSubsRes, latestDeliveryRes, lastSentRes, latestErrorRes] = await Promise.all([
        supabase
          .from('push_subscriptions')
          .select('endpoint, updated_at')
          .eq('user_id', userId)
          .order('updated_at', { ascending: false }),
        supabase
          .from('notification_deliveries')
          .select('status, sent_at, claimed_at')
          .eq('user_id', userId)
          .order('claimed_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabase
          .from('notification_deliveries')
          .select('sent_at')
          .eq('user_id', userId)
          .eq('status', 'sent')
          .not('sent_at', 'is', null)
          .order('sent_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabase
          .from('notification_deliveries')
          .select('error, claimed_at')
          .eq('user_id', userId)
          .not('error', 'is', null)
          .order('claimed_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);

      if (!allSubsRes.error && allSubsRes.data) {
        deviceCountForUser = allSubsRes.data.length;
        if (currentEndpoint) {
          const thisDeviceRow = allSubsRes.data.find((r) => r.endpoint === currentEndpoint);
          if (thisDeviceRow) {
            cloudSyncStatus = 'synced';
            lastSubscriptionUpdatedAt = thisDeviceRow.updated_at;
          } else {
            cloudSyncStatus = 'not_synced';
            lastSubscriptionUpdatedAt = allSubsRes.data[0]?.updated_at ?? null;
          }
        } else {
          cloudSyncStatus = 'no_device_subscription';
          lastSubscriptionUpdatedAt = allSubsRes.data[0]?.updated_at ?? null;
        }
      } else if (allSubsRes.error && currentEndpoint) {
        cloudSyncStatus = 'offline_or_error';
      }

      if (!latestDeliveryRes.error && latestDeliveryRes.data) {
        lastDeliveryStatus = latestDeliveryRes.data.status;
        lastDeliveryAt = latestDeliveryRes.data.sent_at || latestDeliveryRes.data.claimed_at;
      }
      if (!lastSentRes.error && lastSentRes.data) {
        lastSuccessfulPushAt = lastSentRes.data.sent_at;
      }
      if (!latestErrorRes.error && latestErrorRes.data) {
        latestDeliveryError = latestErrorRes.data.error;
        latestDeliveryErrorAt = latestErrorRes.data.claimed_at;
      }
    } catch (err) {
      console.warn('ClassMate: Failed to load push diagnostics:', err);
      if (currentEndpoint) {
        cloudSyncStatus = 'offline_or_error';
      }
    }
  }

  const currentEndpointHash = currentEndpoint ? await hashEndpoint(currentEndpoint) : null;

  return {
    serviceWorkerStatus,
    subscriptionState,
    currentEndpointHash,
    cloudSyncStatus,
    deviceCountForUser,
    lastSubscriptionUpdatedAt,
    lastSuccessfulPushAt,
    lastDeliveryStatus,
    lastDeliveryAt,
    latestDeliveryError,
    latestDeliveryErrorAt,
  };
}

export interface TestPushDeviceResult {
  endpointHash: string;
  origin: string;
  status: 'sent' | 'expired' | 'error';
  retained: boolean;
  message?: string;
}

/**
 * Triggers a real Web Push test notification for the currently authenticated user
 * via the existing send-push-notification Edge Function.
 * Does not modify class schedules or create class-reminder delivery records.
 */
export async function sendTestPushNotification(): Promise<{
  success: boolean;
  message: string;
  traceId?: string;
  thisDeviceExpired?: boolean;
  deviceResults?: TestPushDeviceResult[];
}> {
  if (!isSupabaseConfigured) {
    return { success: false, message: 'Supabase is not configured.' };
  }

  const traceId = `trace-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    const accessToken = sessionData?.session?.access_token;
    if (sessionError || !accessToken) {
      return {
        success: false,
        traceId,
        message: 'You must be signed in with a valid session to send a test push notification.',
      };
    }

    const currentSub = await getCurrentPushSubscription();
    const currentEndpointHash = currentSub?.endpoint
      ? await hashEndpoint(currentSub.endpoint)
      : null;

    const { data, error } = await supabase.functions.invoke('send-push-notification', {
      body: { mode: 'test_push', traceId, currentEndpointHash },
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (error) {
      let detail = error.message || 'Failed to invoke test push.';
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === 'function') {
        try {
          const body = await ctx.json();
          if (body?.error) {
            detail = String(body.error);
          }
        } catch {
          // Ignore non-JSON error body
        }
      }
      return { success: false, traceId, message: detail };
    }

    const sent = Number(data?.sent ?? 0);
    const expiredCount = Number(data?.expired ?? 0);
    const failedCount = Number(data?.failed ?? 0);
    const errors: string[] = Array.isArray(data?.errors) ? data.errors : [];
    const deviceResults: TestPushDeviceResult[] = Array.isArray(data?.deviceResults)
      ? data.deviceResults
      : [];
    const total = Number(
      data?.total ?? (deviceResults.length > 0 ? deviceResults.length : sent + expiredCount + failedCount)
    );

    const thisDeviceResult = currentEndpointHash
      ? deviceResults.find((d) => d.endpointHash === currentEndpointHash)
      : undefined;
    const thisDeviceExpired = thisDeviceResult?.status === 'expired';
    const thisDeviceNotTargeted =
      Boolean(currentEndpointHash) && deviceResults.length > 0 && !thisDeviceResult;

    const breakdown = `Accepted: ${sent}/${total}, Expired (410/404): ${expiredCount}, Failed: ${failedCount}`;

    if (thisDeviceExpired) {
      return {
        success: false,
        traceId,
        thisDeviceExpired: true,
        deviceResults,
        message:
          `[${traceId}] ${breakdown}. This device (${currentEndpointHash}) returned HTTP 410/404 and was removed. ` +
          `Tap "Re-subscribe This Device" to create a fresh push subscription.`,
      };
    }

    if (thisDeviceNotTargeted) {
      return {
        success: false,
        traceId,
        deviceResults,
        message:
          `[${traceId}] ${breakdown}. This device (${currentEndpointHash}) was NOT in Supabase and was NOT targeted. ` +
          `Tap "Sync This Device" or "Re-subscribe This Device" first.`,
      };
    }

    if (sent > 0 && errors.length === 0 && expiredCount === 0 && failedCount === 0) {
      return {
        success: true,
        traceId,
        deviceResults,
        message: `[${traceId}] ${breakdown}. Push service accepted test notification for all registered devices.`,
      };
    }

    if (sent > 0) {
      return {
        success: false,
        traceId,
        deviceResults,
        message: `[${traceId}] ${breakdown}. Details: ${errors.join('; ')}`,
      };
    }

    return {
      success: false,
      traceId,
      deviceResults,
      message: `[${traceId}] ${breakdown}. ${errors.join('; ') || data?.message || 'No active push subscriptions found.'}`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return { success: false, traceId, message: `[${traceId}] Test push failed: ${msg}` };
  }
}

/**
 * Safely repairs only the current device's push subscription without touching other devices.
 * When forceRenew is true, unsubscribes the existing browser PushSubscription first so FCM
 * issues a brand-new endpoint.
 */
export async function repairCurrentDevicePushSubscription(
  userId: string,
  options?: { forceRenew?: boolean }
): Promise<{ success: boolean; message: string }> {
  if (!isWebPushSupported()) {
    return { success: false, message: 'Web Push is not supported on this browser.' };
  }
  if (Notification.permission !== 'granted') {
    return { success: false, message: 'Notification permission must be granted first.' };
  }

  const registration = await getReadyServiceWorkerRegistration();
  if (!registration) {
    return { success: false, message: 'Service worker is not registered.' };
  }

  try {
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      const serialized = serializePushSubscription(existing);
      const expectedKey = isVapidConfigured() ? urlBase64ToUint8Array(VAPID_PUBLIC_KEY) : null;
      const existingKeyBuf = existing.options?.applicationServerKey;
      const keyMatches =
        expectedKey && existingKeyBuf
          ? uint8ArraysEqual(new Uint8Array(existingKeyBuf), expectedKey)
          : true;

      if (!options?.forceRenew && serialized && keyMatches) {
        const syncRes = await savePushSubscriptionToSupabase(userId, serialized);
        return syncRes.success
          ? { success: true, message: 'Existing device subscription synced to your account.' }
          : syncRes;
      }

      // Replace only this device's stale/mismatched/expired subscription
      await deletePushSubscriptionFromSupabase(userId, existing.endpoint);
      await existing.unsubscribe();
    }

    const subRes = await subscribeToWebPush();
    if (!subRes.success || !subRes.subscription) {
      return { success: false, message: subRes.message };
    }

    const saveRes = await savePushSubscriptionToSupabase(userId, subRes.subscription);
    if (!saveRes.success) {
      return saveRes;
    }

    return {
      success: true,
      message: options?.forceRenew
        ? 'Fresh push subscription created and synced for this device.'
        : 'Device push subscription repaired and synced.',
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    return { success: false, message: `Repair failed: ${msg}` };
  }
}

