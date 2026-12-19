import { useQuery } from '@tanstack/react-query';
import { authService } from './auth.service';

const CACHE_KEYS = {
  appointments: 'appointments',
  encounters: 'encounters',
  labResults: 'labResults',
  profile: 'profile',
};

// In-memory store replacing AsyncStorage (avoids the missing dependency)
const memoryCache = new Map<string, string>();

export class OfflineCacheService {
  static async cacheAppointments(appointments: any[]): Promise<void> {
    memoryCache.set(CACHE_KEYS.appointments, JSON.stringify(appointments));
  }

  static async getCachedAppointments(): Promise<any[]> {
    const cached = memoryCache.get(CACHE_KEYS.appointments);
    return cached ? JSON.parse(cached) : [];
  }

  static async cacheEncounters(encounters: any[]): Promise<void> {
    memoryCache.set(CACHE_KEYS.encounters, JSON.stringify(encounters));
  }

  static async getCachedEncounters(): Promise<any[]> {
    const cached = memoryCache.get(CACHE_KEYS.encounters);
    return cached ? JSON.parse(cached) : [];
  }

  static async cacheLabResults(results: any[]): Promise<void> {
    memoryCache.set(CACHE_KEYS.labResults, JSON.stringify(results));
  }

  static async getCachedLabResults(): Promise<any[]> {
    const cached = memoryCache.get(CACHE_KEYS.labResults);
    return cached ? JSON.parse(cached) : [];
  }

  static async clearCache(): Promise<void> {
    Object.values(CACHE_KEYS).forEach((key) => memoryCache.delete(key));
  }
}

export function useAppointmentsWithCache() {
  return useQuery({
    queryKey: ['appointments'],
    queryFn: async () => {
      try {
        const api = authService.getApiClient();
        const response = await api.get('/appointments');
        await OfflineCacheService.cacheAppointments(response.data.data);
        return response.data.data;
      } catch (error) {
        // Return cached data on error
        return OfflineCacheService.getCachedAppointments();
      }
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
  });
}

export function useEncountersWithCache() {
  return useQuery({
    queryKey: ['encounters'],
    queryFn: async () => {
      try {
        const api = authService.getApiClient();
        const response = await api.get('/encounters');
        await OfflineCacheService.cacheEncounters(response.data.data);
        return response.data.data;
      } catch (error) {
        return OfflineCacheService.getCachedEncounters();
      }
    },
    staleTime: 5 * 60 * 1000,
  });
}
