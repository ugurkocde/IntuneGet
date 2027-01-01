import type { ParsedAuthToken } from '@/lib/auth/parse-token';
import type { createServerClient } from '@/lib/supabase';

export async function ensureSccmProfile(db: ReturnType<typeof createServerClient>, auth: ParsedAuthToken) {
  const { error } = await db.from('user_profiles').upsert(
    { id: auth.userId, email: auth.email?.trim() || null },
    { onConflict: 'id', ignoreDuplicates: true }
  );
  if (error) throw error;
}
