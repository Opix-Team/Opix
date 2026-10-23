import { passkeyHandler } from "../_shared/passkeys.ts";
Deno.serve(passkeyHandler("register-options"));