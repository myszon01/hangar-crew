# crew-usage-litellm

A usage extension for [Agent Hangar](https://github.com/myszon01/agent-hangar) (`usage-provider/1`). It shows your
LiteLLM proxy virtual key's **spend**, **budget** (with when it resets) and **rate limits** as a card in Hangar's
**Account usage**, labelled "Reported by crew-usage-litellm, third-party". Past Hangar's warning threshold of the
budget, Hangar puts one warning in the inbox. It never pauses or stops a session, and never feeds the per-session
spend cap.

It is read-only: every few minutes it asks the proxy `GET /key/info` about the key it is given, and nothing else.

## Use a dedicated read-only virtual key, never the master key

The LiteLLM master key can do everything on the proxy. Don't give it to this extension, and don't give it a key
you send model traffic with either. Create (or ask your proxy's admin for) a **dedicated virtual key** for this
extension that can only read its own information, e.g. one generated with
`"permissions": {"get_spend_routes": true}` or the `read_only` role. The card then shows that key's spend and
budget.

## Set it up

1. **The proxy URL.** Either set `LITELLM_PROXY_URL` in the environment Hangar starts from, or create
   `~/.config/crew-usage-litellm/config.json` (`%APPDATA%\crew-usage-litellm\config.json` on Windows;
   `$XDG_CONFIG_HOME` if you set it):

   ```json
   { "proxyUrl": "https://litellm.example.com" }
   ```

   It must be `https://`, or `http://` to this computer only (`localhost`, `127.0.0.1`, `[::1]`). A URL with a user
   name or password in it is refused. The key is sent only to this URL: a redirect anywhere is an error.

2. **The key, in your OS keychain**, under the service `crew-usage-litellm` and the proxy URL exactly as above
   (no trailing slash) as the account. Each command asks for the key, so it isn't left in your shell history:

   - macOS: `security add-generic-password -s crew-usage-litellm -a https://litellm.example.com -w`
   - Linux (libsecret): `secret-tool store --label="LiteLLM virtual key" service crew-usage-litellm account https://litellm.example.com`
   - Windows, in Windows PowerShell (5.1, not PowerShell 7):

     ```powershell
     $k = Read-Host -AsSecureString 'LiteLLM virtual key'
     [void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType = WindowsRuntime]
     $p = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($k))
     (New-Object Windows.Security.Credentials.PasswordVault).Add((New-Object Windows.Security.Credentials.PasswordCredential('crew-usage-litellm', 'https://litellm.example.com', $p)))
     ```

   **Less safe:** if there is no key in the keychain, the extension reads `LITELLM_API_KEY` from the environment
   Hangar starts from. Anything else started from that environment can read it too, so the card then says "Key
   from LITELLM_API_KEY, which is less safe than the keychain".

3. **Load the pack** in Hangar and, in **Account usage**, under **Usage extensions**, turn on **LiteLLM (from
   crew-usage-litellm, third-party)**. It is off until you do. The row says what it runs, how often (every 5
   minutes), and which of your environment variables it can read: Hangar gives it only your PATH, home, locale and
   proxy settings and `LITELLM_PROXY_URL` and `LITELLM_API_KEY`, none of your other environment. Turning it off
   stops it at once and removes its card.

## What it sends Hangar

One `usage-provider/1` answer: an account named after the key's alias (or "virtual key"), its spend in USD, its
`max_budget` and `budget_reset_at` when set, and its `rpm_limit` and `tpm_limit`. Never the key, and never
anything else of the proxy's answer. When something is wrong (no URL, no key, the proxy refused the key, a
redirect, a timeout) it says what, and Hangar shows that on the extension's row.

To try it by hand: `node usage/litellm.mjs < /dev/null` prints the answer it would give.
