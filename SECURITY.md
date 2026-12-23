# Security and privacy

This project handles portal credentials, session cookies, and student records. Run it on infrastructure you control and use only accounts you are authorized to access.

## Local data

| Location | Contents | Handling |
| --- | --- | --- |
| Terminal and shell history | The CLI displays the password during entry. Arguments may also appear in shell history. | Use a private terminal and enter credentials at the prompts. |
| `srm/temp/current_captcha.png` | Temporary login image | Remove any leftover image if a run is interrupted. |
| `srm/output/` | JSON reports named with the NetID | Keep exports out of version control, shared storage, and screenshots. |
| `srm/.sessions.json` and its temporary file | Unencrypted portal cookies indexed by session ID | Restrict file access. If you change `SESSION_STORE`, keep the new location private. |
| `.wrangler/` | Local Worker state, which can include reports and login data | Keep this directory local. |

Treat a session ID like a credential. Prefer cookies to query parameters, which can appear in request logs. The local server can log a session ID when a session expires. Redact logs before sharing them.

## Hosting

- Keep the local server on a trusted network. It does not bind exclusively to loopback.
- Limit access to trusted clients. The Worker reflects the request origin and allows credentials. Restrict browser origins and enforce access controls before exposing the API.
- Protect traffic with HTTPS. Keep secrets in the deployment environment and out of source files, examples, and build logs.
- Review the configured OCR destination before use. An enabled integration sends CAPTCHA images to that service. The CLI uses manual input.
- Log out explicitly. An expired portal session can leave a cached report on the server. Treat 401 responses as sensitive even when login has expired.

## Reporting a problem

For a security issue, use a private channel such as GitHub private vulnerability reporting if the repository has it enabled. Include the affected component, a description of the behavior, and a reproduction using fictional data.

Never post credentials, session IDs, portal HTML, request traces, actual reports, or unredacted screenshots in a public issue. If a credential was committed, notify its owner privately so they can revoke or rotate it. Removing the latest copy leaves earlier commits intact.
