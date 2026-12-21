import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import axios from 'axios';
import { API_URL } from '../config';

// TODO: Implement full push notification flow for Issue #1461

// Key under which the registered Expo push token is stored, mirroring the
// 'accessToken'/'refreshToken' keys in auth.service.ts. Written once
// registerDevice() is implemented (#1461); read here so logout can
// deregister whatever token, if any, is currently on file.
const PUSH_TOKEN_KEY = 'expoPushToken';

/**
 * Push notification service for handling device registration and deep linking.
 *
 * Features to implement:
 * - Request notification permissions with explanation screen
 * - Register Expo push token via POST /devices endpoint
 * - Handle notification taps with deep linking
 * - Unregister token on logout
 * - Per-notification-type settings toggle
 */

export class PushNotificationService {
  private static instance: PushNotificationService;

  private constructor() {}

  static getInstance(): PushNotificationService {
    if (!PushNotificationService.instance) {
      PushNotificationService.instance = new PushNotificationService();
    }
    return PushNotificationService.instance;
  }

  /**
   * Request notification permissions and set up listeners.
   * TODO: Add explanation screen before requesting permissions
   */
  async requestPermissions(): Promise<void> {
    // TODO: Implement:
    // 1. Show explanation screen about appointment reminders and lab alerts
    // 2. Call Notifications.requestPermissionsAsync()
    // 3. Return user's permission decision
  }

  /**
   * Register the device's Expo push token with the backend.
   * TODO: Call POST /devices with token and notification preferences
   */
  async registerDevice(): Promise<void> {
    // TODO: Implement:
    // 1. Get token via Notifications.getExpoPushTokenAsync()
    // 2. Store token securely using expo-secure-store
    // 3. POST to /devices endpoint with:
    //    - token
    //    - device_type (ios/android)
    //    - notification_preferences (appointment_reminders, lab_ready_alerts, etc.)
    // 4. Handle registration errors gracefully
  }

  /**
   * Set up notification listeners for handling taps and foreground notifications.
   * TODO: Implement deep linking to matching screens
   */
  setupNotificationListeners(): void {
    // TODO: Implement:
    // 1. Foreground notification handler (show alert while app is open)
    // 2. Notification tap handler for deep linking:
    //    - appointment_reminder → AppointmentDetailsScreen with id
    //    - lab_ready_alert → LabResultsScreen with test_id
    //    - message_notification → MessagesScreen
    // 3. Handle notification data payload parsing
  }

  /**
   * Unregister device from push notifications on logout.
   *
   * Best-effort: if the deregistration request fails (network outage,
   * already-expired session, etc.) the local token is still cleared, since
   * the alternative — leaving a stale token in SecureStore — risks an
   * unregistered token being treated as still-active on next launch.
   * Account notifications are not security-sensitive, so this mirrors the
   * same non-fatal philosophy already used for push delivery failures on
   * the backend (see notification.service.ts's DeviceNotRegistered handling).
   */
  async unregisterDevice(): Promise<void> {
    const token = await SecureStore.getItemAsync(PUSH_TOKEN_KEY);
    if (!token) return;

    try {
      const accessToken = await SecureStore.getItemAsync('accessToken');
      await axios.delete(`${API_URL}/users/me/push-token`, {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
        data: { expoPushToken: token },
      });
    } catch (error) {
      console.error('Failed to deregister push token:', error);
    } finally {
      await SecureStore.deleteItemAsync(PUSH_TOKEN_KEY);
    }
  }

  /**
   * Toggle specific notification type preferences.
   * TODO: Call PATCH /devices endpoint to update preferences
   */
  async updateNotificationPreferences(
    appointmentReminders: boolean,
    labReadyAlerts: boolean,
    messageNotifications: boolean
  ): Promise<void> {
    // TODO: Implement:
    // 1. PATCH /devices endpoint with new preferences
    // 2. Update local store with preferences
    // 3. Show confirmation toast
  }

  /**
   * Initialize push notification system on app startup.
   */
  async initialize(): Promise<void> {
    try {
      // TODO: Call this on app startup in RootNavigator or App.tsx
      // 1. Check if user is authenticated
      // 2. Check if notifications are already registered
      // 3. Request permissions if not already granted
      // 4. Register device if token not found in secure store
      // 5. Set up notification listeners
    } catch (error) {
      console.error('Failed to initialize push notifications:', error);
    }
  }

  /**
   * Clean up notifications on app shutdown.
   */
  cleanup(): void {
    // TODO: Remove all notification listeners
  }
}

export const pushNotificationService = PushNotificationService.getInstance();
