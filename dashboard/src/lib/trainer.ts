import { createContext, useContext } from 'react';

// Kept out of main.tsx: pages import useTrainer, and importing the entry module from a
// page makes hot reload run main.tsx again and mount the app twice.

export type Trainer = {
  id: string; full_name: string; business_name: string | null; whatsapp_number: string | null; timezone: string;
  default_currency: string; default_session_minutes: number; branding: any; google_connected_at: string | null;
};

export const TrainerCtx = createContext<{ trainer: Trainer; refresh: () => Promise<void>; anonymous: boolean } | null>(null);

export const useTrainer = () => {
  const v = useContext(TrainerCtx);
  if (!v) throw new Error('No trainer');
  return v;
};
