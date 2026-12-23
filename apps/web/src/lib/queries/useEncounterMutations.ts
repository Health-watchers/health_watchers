import { useMutation, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/queryKeys';
import { fetchWithAuth } from '@/lib/auth';
import { API_V1 } from '@/lib/api';

async function readError(res: Response): Promise<string> {
  const body = await res.json().catch(() => ({}));
  return body.message ?? `Error ${res.status}`;
}

/** Payload accepted by POST /encounters. Shape is owned by the create form. */
export type CreateEncounterPayload = Record<string, unknown>;

export function useCreateEncounter() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: CreateEncounterPayload) => {
      const res = await fetchWithAuth(`${API_V1}/encounters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(await readError(res));
      const data = await res.json();
      return data.data ?? data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.encounters.all });
    },
  });
}

export function useDeleteEncounter() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetchWithAuth(`${API_V1}/encounters/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(await readError(res));
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.encounters.all });
    },
  });
}
