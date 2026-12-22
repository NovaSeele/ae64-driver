# nginx notes for `/api/keyboard-info`

1. **Direct proxy (no upstream keepalive):** Include `kbi-http.conf` in `http { ... }` and `kbi-location.conf` inside the `server { ... }` block of `/etc/nginx/sites-available/everdriver`. `kbi-location.conf` proxies directly to `http://127.0.0.1:8791` with `Connection: close` and no upstream `keepalive`: Node closes idle sockets after 5 s and nginx does not retry a `POST` on a stale keepalive connection, which would otherwise surface as random `502`s.

2. **PROXY protocol, Cloudflare ranges, and `OPTIONS` preflights:**
   - Behind the stream TLS/SNI frontend, `$remote_addr` is always `127.0.0.1`, so `geo $proxy_protocol_addr` checks the real peer IP. Only connections from Cloudflare's published IPv4/IPv6 ranges trust `CF-Connecting-IP`; all other connections use `$proxy_protocol_addr`. `proxy_set_header X-KBI-Addr $kbi_client_addr;` overwrites any client-supplied header. Refresh the ranges from `https://www.cloudflare.com/ips-v4` and `https://www.cloudflare.com/ips-v6` periodically.
   - `map $request_method $kbi_limit_key` maps `OPTIONS` to `""` so CORS preflights do not consume the `limit_req` bucket (a desktop report would otherwise cost two requests and a `429` on preflight reads as a network error).

3. **Security headers & `Permissions-Policy`:**
   - Update **every** `Permissions-Policy` header in `/etc/nginx/sites-available/everdriver` (server block and every `location` that repeats headers) from `usb=()` to `usb=(self)` before deploying the web build. `sw.js` caches response headers at fetch time, so `usb=(self)` must be live first.
   - Because `add_header` inside `location = /api/keyboard-info` and `@kbi_err_*` drops server-level `add_header` directives, copy the site's server-level security headers into the marked section of `kbi-location.conf` when installing from the live site file.

4. **CORS ownership (single header guarantee):**
   - For proxied responses (200, 204, 400, 403, 405, 408, 415, Node 429, 503), the Node service emits `Access-Control-Allow-Origin` and `Vary: Origin`. `location = /api/keyboard-info` does **not** add `Access-Control-Allow-Origin`.
   - For nginx-generated errors (`413` from `client_max_body_size`, `429` from `limit_req`, `502`/`504` on upstream failure or timeout), `proxy_intercept_errors` stays `off` and `error_page` routes to `@kbi_err_*`, where nginx is the sole emitter of JSON, `Cache-Control: no-store`, `Vary: Origin`, and `Access-Control-Allow-Origin` (omitted automatically when `$kbi_cors_origin` is empty).
