-- CCC 011: WebRTC (WHIP) address for "Go live from this device" in the console.
-- Run AFTER 010 (self-hosted: psql in the supabase-db container).
ALTER TABLE streaming_settings
  ADD COLUMN IF NOT EXISTS whip_url TEXT CHECK (whip_url IS NULL OR whip_url ~* '^https://[^/\s]+/?$');
NOTIFY pgrst, 'reload schema';
