# Security Policy

## Supported Versions

Only the latest release and nightly `morello/huntlog:latest` build receive active security patches. Images are rebuilt nightly via GitHub Actions against fresh base images and scanned with `govulncheck` and Grype.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories (`Security -> Advisories -> Report a vulnerability` on `morellonet/huntlog`) with:
- A description of the vulnerability and affected endpoint or component.
- Steps to reproduce or a minimal proof of concept.
- Potential impact (e.g. authentication bypass, anonymous redaction leak, SSRF, XSS).

## Security Design Principles

- **Minimal runtime:** Static Go binary (`CGO_ENABLED=0`) on distroless `dhi.io/static` (no shell, no package manager).
- **Least-privilege container:** Runs as non-root `1000:1000` with `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, and bounded `tmpfs`.
- **Rate limiting & proxy trust:** Login attempts are rate-limited per IP and per account; forwarded client IP headers are honored only from `TRUSTED_PROXIES`.
- **EXIF stripping:** Uploaded photos are decoded and re-encoded into 5 JPEG sizes with all EXIF metadata removed before storage or serving.
