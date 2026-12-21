import { create } from 'zustand';
import * as SecureStore from 'expo-secure-store';

interface AuthState {
  isAuthenticated: boolean;
  mfaRequired: boolean;
  tempToken: string | null;
  hydrated: boolean;
  setAuthenticated: (value: boolean) => void;
  setMfaRequired: (value: boolean, token: string | null) => void;
  logout: () => Promise<void>;
  hydrate: () => Promise<void>;
}

export const useAuthStore = create<AuthState>((set) => ({
  isAuthenticated: false,
  mfaRequired: false,
  tempToken: null,
  hydrated: false,

  setAuthenticated: (value) => set({ isAuthenticated: value, mfaRequired: false, tempToken: null }),

  setMfaRequired: (value, token) => set({ mfaRequired: value, tempToken: token }),

  logout: async () => {
    await SecureStore.deleteItemAsync('accessToken');
    await SecureStore.deleteItemAsync('refreshToken');
    set({ isAuthenticated: false, mfaRequired: false, tempToken: null });
  },

  hydrate: async () => {
    const token = await SecureStore.getItemAsync('accessToken');
    set({ isAuthenticated: !!token, hydrated: true });
  },
}));
