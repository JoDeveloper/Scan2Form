# Scan2Form

Scan documents from a physical scanner directly into a browser form through a small local bridge.

The bridge runs on the user's computer, keeps scan output in a temporary directory, and removes the result after it has been delivered. It supports NAPS2 on Windows, macOS, and Linux, plus SANE on macOS and Linux.

## Upgrading from 1.x

The default loopback URL still works in 2.0. For other setups, check these changes before upgrading.

- [Network access](#network-access) requires HTTPS and a bearer token. Set the client URL to the final HTTPS endpoint because the client rejects redirects.
- [Device discovery](#local-access-and-device-discovery) requires a trusted browser origin or a configured token. Send the token from scripts that omit browser headers.
- [Temporary storage](#temporary-storage-and-scan-limits) must be private. If startup rejects an existing directory, set `TEMP_DIR` to a new location under a trusted parent.

## Quick start

Install the package and start the local bridge:

```bash
npm install scan2form
npx scan2form-server
```

The bridge also supports `--help` and `--version`, and shuts down cleanly on `Ctrl+C` / `SIGTERM` (it stops accepting connections, cancels any scan in progress, and exits).

Open the included example at [http://127.0.0.1:3000/example/index.html](http://127.0.0.1:3000/example/index.html).

In a browser application:

```javascript
import { Scan2Form } from 'scan2form';

const scanner = new Scan2Form();
const result = await scanner.scanToInput('document-upload', {
    format: 'pdf',
    dpi: 300,
    mode: 'color',
});

if (!result.success) {
    console.error(result.error);
}
```

The target must be a normal file input:

```html
<input id="document-upload" name="document" type="file">
```

## Client API

`Scan2Form` accepts either the bridge URL string used by older versions or an options object:

```javascript
const scanner = new Scan2Form({
    bridgeUrl: 'http://127.0.0.1:3000',
    requestTimeoutMs: 90000,
    token: 'optional-local-token',
});
```

Available methods:

- `getHealth()` returns bridge status, engine, supported formats, and busy state.
- `isAvailable()` returns the backwards-compatible availability result.
- `listDevices({ refresh: true })` returns device objects with `id`, `name`, and `driver` when available.
- `getDevices()` returns the backwards-compatible array of device names.
- `scan(options)` returns a `File` without touching the DOM.
- `scanToInput(inputId, options)` attaches the returned file and dispatches a bubbling `change` event.

Scan options:

```typescript
type ScanFormat = 'pdf' | 'jpg' | 'jpeg' | 'png';
type ScanMode = 'color' | 'gray' | 'bw';

interface ScanRequestOptions {
    format?: ScanFormat;
    deviceId?: string;
    dpi?: number;       // 75 through 600
    mode?: ScanMode;
    signal?: AbortSignal;
}
```

Cancel a scan with the standard browser API:

```javascript
const controller = new AbortController();
const pendingScan = scanner.scan({ format: 'pdf', signal: controller.signal });
controller.abort();
await pendingScan;
```

## Scanner engines

### NAPS2

NAPS2 is the recommended option on Windows. Install it and make `naps2.console` available on `PATH`. The bridge uses the configured NAPS2 profile when no device or advanced option is selected. When a device or override is selected, it uses NAPS2's command-line device mode.

If your system needs a specific driver, set `NAPS2_DRIVER` to `wia`, `twain`, `sane`, `escl`, or `apple` before starting the bridge. See the [NAPS2 command-line documentation](https://www.naps2.com/doc/command-line) for driver and device details.

### SANE

On macOS or Linux, install SANE and verify that `scanimage --version` works:

```bash
# macOS
brew install sane-backends

# Debian or Ubuntu
sudo apt-get install sane-utils
```

The bridge uses `scanimage` for capture and `sips` for format conversion on the SANE path.

## Security and configuration

### Zero runtime dependencies

The bridge uses Node.js built-ins for HTTP, HTTPS, file handling and process control. The npm package has no runtime dependencies. Scanner software is installed separately. On Windows the bridge also runs the system's Windows PowerShell at startup to check directory permissions.

### Local access and device discovery

Keep the default `127.0.0.1:3000` listener for local use. HTTP is supported only for `127.0.0.1`, `localhost` and `[::1]`. Set `SCAN2FORM_API_TOKEN` to require a bearer token for all API calls, including local ones.

The example connects to the origin that served it. To let another application call the bridge, list its exact origins, including any nonstandard ports.

```bash
SCAN2FORM_ALLOWED_ORIGINS=https://app.example.com,http://localhost:5173 npx scan2form-server
```

Device listing and forced refresh require a trusted browser origin or a valid configured token. For same-origin browser requests without an `Origin` header, the bridge checks `Sec-Fetch-Site: same-origin` and the local `Host` header. Scripts and other clients that omit these headers should configure a token. Concurrent refreshes share one discovery operation. Both cached and forced requests count toward the device limits. A `429` response includes `Retry-After` in seconds.

### Network access

**Network listeners require HTTPS and a bearer token.** The bridge refuses to start if either is missing. Set a long random `SCAN2FORM_API_TOKEN` in the service environment and use a certificate whose subject alternative names include the hostname or IP address clients use. Install the issuing CA on each client if it is private. Keep certificate verification enabled and store the private key outside the served directories.

```bash
# SCAN2FORM_API_TOKEN is already set in the environment.
HOST=192.168.1.20 \
SCAN2FORM_TLS_CERT_FILE=/secure/bridge-chain.pem \
SCAN2FORM_TLS_KEY_FILE=/secure/bridge-key.pem \
SCAN2FORM_ALLOWED_ORIGINS=https://app.example.com \
npx scan2form-server
```

```javascript
const scanner = new Scan2Form({
    bridgeUrl: 'https://192.168.1.20:3000',
    token: bridgeToken, // Supplied at runtime, for example through a password input
});
```

The client rejects remote HTTP URLs even without a token and refuses redirects. Use the final HTTPS URL directly. If you previously used a token over a LAN HTTP connection, rotate it before switching to HTTPS.

### Temporary storage and scan limits

Use a dedicated `TEMP_DIR` outside the example and browser bundle. The bridge creates a missing directory and refuses an unsafe existing one. On POSIX the directory must belong to the bridge user with mode `0700`. Use trusted parents without symlinks or shared write access, apart from sticky directories such as `/tmp`. On Windows choose a new directory under an existing trusted parent. The bridge creates a protected inheritable DACL for the current user, SYSTEM and Administrators, and verifies inheritance. If an old directory fails these checks, point `TEMP_DIR` at a new private location.

Each scan runs in a fresh subdirectory. The bridge checks the opened file, streams at most its validated size and removes it after delivery or cancellation. Startup also cleans up stale scans. Only one request can own the scanner through capture and delivery. Another request receives `409` while it is busy. The bridge closes stalled transfers and enforces a separate total delivery deadline.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Local bridge port |
| `HOST` | `127.0.0.1` | Bind address |
| `SCAN2FORM_TLS_CERT_FILE` | unset | PEM certificate chain, required outside loopback |
| `SCAN2FORM_TLS_KEY_FILE` | unset | Matching PEM private key, required outside loopback |
| `TEMP_DIR` | `dist/temp_scans` | Dedicated private scan directory |
| `SCAN_TIMEOUT_MS` | `60000` | Maximum engine command duration |
| `DELIVERY_TIMEOUT_MS` | `60000` | Total time allowed to deliver a scan |
| `DELIVERY_IDLE_TIMEOUT_MS` | `15000` | Maximum idle time during scan delivery |
| `ENGINE_CACHE_TTL_MS` | `30000` | How long a detected scanner engine is reused |
| `DEVICE_CACHE_TTL_MS` | `10000` | How long the device list is reused |
| `TEMP_FILE_MAX_AGE_MS` | `7200000` | Age at which stale scan files are removed at startup |
| `MAX_SCAN_BYTES` | `104857600` | Maximum delivered scan size |
| `MAX_COMMAND_OUTPUT_BYTES` | `1048576` | Maximum scanner command output captured in memory |
| `MAX_SCAN_REQUESTS_PER_WINDOW` | `6` | Scan requests allowed per rate-limit window and client |
| `MAX_DEVICE_REQUESTS_PER_WINDOW` | `12` | Device requests per client per window |
| `MAX_GLOBAL_DEVICE_REQUESTS_PER_WINDOW` | `60` | Device requests across all clients per window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Window for separate scan and device limits |
| `JSON_BODY_LIMIT_BYTES` | `16384` | Maximum accepted JSON request body size |
| `SCAN2FORM_ALLOWED_ORIGINS` | bridge and loopback origins | Exact browser origin allowlist |
| `SCAN2FORM_API_TOKEN` | unset | Bearer token, required outside loopback |
| `NAPS2_DRIVER` | platform default | NAPS2 driver used for device mode |

## Development

The HTTPS integration test uses the OpenSSL CLI to generate a temporary test certificate.

```bash
npm install
npm run build
npm test
```

The bridge server runs on Node.js built-ins only — keep the `dependencies` section of `package.json` empty. Anything the server needs must come from the standard library; this is deliberate (see [Security and configuration](#security-and-configuration)) and is what keeps the package's supply-chain footprint at zero.

The package publishes the compiled server, the browser ESM client, and the example UI. The browser bundle is served at `/dist/esm/scanner-client.js`; the server bundle is not exposed as a static web asset.
