import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { authService } from '../services/auth.service';
import { useAuthStore } from '../stores/authStore';

export function MFAScreen() {
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const tempToken = useAuthStore((s) => s.tempToken);
  const setAuthenticated = useAuthStore((s) => s.setAuthenticated);
  const setMfaRequired = useAuthStore((s) => s.setMfaRequired);

  async function handleVerify() {
    if (!code) {
      Alert.alert('Error', 'Please enter the MFA code.');
      return;
    }
    setLoading(true);
    try {
      await authService.verifyMfa(code, tempToken ?? '');
      setAuthenticated(true);
      setMfaRequired(false, null);
    } catch (err: any) {
      Alert.alert('Verification failed', err?.message ?? 'Invalid code.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Two-Factor Authentication</Text>
      <Text style={styles.subtitle}>Enter the 6-digit code from your authenticator app.</Text>
      <TextInput
        style={styles.input}
        placeholder="000000"
        value={code}
        onChangeText={setCode}
        keyboardType="number-pad"
        maxLength={6}
        testID="mfa-input"
      />
      {loading ? (
        <ActivityIndicator size="large" color="#007AFF" />
      ) : (
        <TouchableOpacity style={styles.button} onPress={handleVerify} testID="mfa-verify-button">
          <Text style={styles.buttonText}>Verify</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#fff' },
  title: {
    fontSize: 24,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 12,
    color: '#1a1a2e',
  },
  subtitle: { textAlign: 'center', color: '#6b7280', marginBottom: 24, fontSize: 14 },
  input: {
    borderWidth: 1,
    borderColor: '#d1d5db',
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
    fontSize: 24,
    textAlign: 'center',
    letterSpacing: 8,
  },
  button: {
    backgroundColor: '#007AFF',
    borderRadius: 8,
    padding: 14,
    alignItems: 'center',
  },
  buttonText: { color: '#fff', fontSize: 16, fontWeight: '600' },
});
