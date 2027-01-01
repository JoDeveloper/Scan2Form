# Security Policy

## Trust posture

Scan2Form is a local bridge that lets a browser page use the machine's physical scanner. Everything below is visible, intended behavior — documented here so users and supply-chain scanners can evaluate it accurately.

### Zero runtime dependencies

The package declares **no runtime dependencies**. The bridge uses Node.js built-ins, including `node:http`, `node:https`, `node:fs`, `node:crypto` and `node:child_process`.

### What the process does

- **Listens on loopback** at `127.0.0.1:3000` by default. Other network interfaces require native HTTPS and a bearer token. The browser client rejects remote HTTP URLs and redirects. See [network configuration](README.md#network-access) for certificate and token setup.
- **Checks access** against exact browser origins and compares configured bearer tokens with `crypto.timingSafeEqual`. Originless device requests require a valid configured token or a same-origin browser signal with a matching loopback Host. A token is optional on loopback. Other local processes can use a tokenless bridge.
- **Runs installed scanner software** (`naps2.console`, `scanimage`, `sips`) directly with argument arrays. The bridge validates device identifiers and supplies each as one argument.
- **Reads configuration** from the environment, including the API token and paths to the TLS certificate and private key. The bridge has no telemetry or update check.
- **Checks private storage** before listening. POSIX checks include ownership, directory mode and parent permissions. Windows uses a fixed Windows PowerShell program to establish and verify a protected directory ACL and child inheritance. The directory path is passed as data.
- **Isolates each scan** in a new private directory. The bridge checks file type, link count and size on the descriptor used for delivery. POSIX opens refuse symlinks and apply mode `0600` to the open file. Windows checks file identity across the open. The bridge removes output after delivery, timeout or cancellation and checks for stale scans on startup.

### Request handling safeguards

- Strict JSON request parsing with a 16 KB body limit (`JSON_BODY_LIMIT_BYTES`)
- Per-client scan limits and a single active request through capture, delivery and cleanup
- Per-client and global device limits, cached results and one discovery operation shared by overlapping refreshes
- Absolute and idle timeouts on scan delivery
- Bounded scanner command output and duration; scans are aborted when the client disconnects
- Security headers on every response (`Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`, `Permissions-Policy`)
- Static serving restricted to the example UI and the browser client bundle, with path-traversal and dotfile protection
- Non-cacheable API and scan responses (`Cache-Control: no-store`)

## Reporting a vulnerability

Report suspected vulnerabilities privately via [GitHub security advisories](https://github.com/JoDeveloper/Scan2Form/security/advisories/new) or by opening an issue marked as a security concern. Please include reproduction steps and affected versions. Reports are acknowledged within a few days.
