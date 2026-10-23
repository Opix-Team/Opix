ALTER TABLE public.passkeys ADD COLUMN rp_id text;
COMMENT ON COLUMN public.passkeys.rp_id IS 'WebAuthn relying-party hostname; credentials are usable only on their registered domain.';
REVOKE SELECT ON public.passkey_backup_codes FROM authenticated;
