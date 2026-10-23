# Architecture
- Passkeys use SimpleWebAuthn with authenticated edge functions and origin-bound, single-use challenges; never implement cryptographic verification in the browser.
- Passkey confirmation is an application UI gate, not backend MFA; session confirmation is isolated per auth session and tab.