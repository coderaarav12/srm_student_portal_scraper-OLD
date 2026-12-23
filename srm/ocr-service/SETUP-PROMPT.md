# OCR service deployment checklist

This checklist applies to the optional [OCR service](README.md). The command-line scraper works without it.

## Access and configuration

- Confirm that the service is permitted for your use case and that the model source is trusted.
- Keep the listening port private. The default host listens on all interfaces.
- Store the shared key in a secret manager or a restricted environment file. Do not print it, send it in a handoff message, or include it in shell history.
- Restrict access to health checks because they disclose the model path and authentication status.
- Configure the server process to receive its environment variables. Keep local configuration files outside the repository.

## Verification

- Check that the service starts and reports the expected authentication status.
- With authentication enabled, verify that an unauthenticated image request returns HTTP 401.
- Check that request logs omit authorization headers, image bodies, and student data.
- Document who manages access, where service settings are stored, and how to revoke the key. Refer to secrets by name only.

See the [security and privacy guide](../../SECURITY.md) for reporting and incident handling.
