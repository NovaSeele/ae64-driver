# nginx notes for `/api/keyboard-info` and `/api/switch-lists`

1. **Direct proxy (no upstream keepalive):** Include `kbi-http.conf` and then `swl-http.conf` in `http { ... }`, and include `kbi-location.conf` and `swl-location.conf` inside the `server { ... }` block of `/etc/nginx/sites-available/everdriver`. Both locations proxy directly to `http://127.0.0.1:8791` with `Connection: close` and no upstream `keepalive`: Node closes idle sockets after 5 s and nginx does not retry a `POST` on a stale keepalive connection, which would otherwise surface as random `502`s.

2. **PROXY protocol, Cloudflare ranges, and `OPTIONS` preflights:**
   - Behind the stream TLS/SNI frontend, `$remote_addr` is always `127.0.0.1`, so `geo $proxy_protocol_addr` checks the real peer IP. Only connections from Cloudflare's published IPv4/IPv6 ranges trust `CF-Connecting-IP`; all other connections use `$proxy_protocol_addr`. `proxy_set_header X-KBI-Addr $kbi_client_addr;` overwrites any client-supplied header. Refresh the ranges from `https://www.cloudflare.com/ips-v4` and `https://www.cloudflare.com/ips-v6` periodically.
   - `map $request_method $kbi_limit_key` maps `OPTIONS` to `""` so CORS preflights do not consume the `limit_req` bucket (a desktop report would otherwise cost two requests and a `429` on preflight reads as a network error).
   - `swl-http.conf` reuses `$kbi_client_addr`, `$kbi_limit_key`, and `$kbi_cors_origin` from `kbi-http.conf` and adds `zone=swl_per_ip:4m rate=60r/m` (`burst=30 nodelay` in `swl-location.conf`, sized for the app's 2 s poll loop).

3. **Security headers & `Permissions-Policy`:**
   - Update **every** `Permissions-Policy` header in `/etc/nginx/sites-available/everdriver` (server block and every `location` that repeats headers) from `usb=()` to `usb=(self)` before deploying the web build. `sw.js` caches response headers at fetch time, so `usb=(self)` must be live first.
   - Because `add_header` inside `location = /api/keyboard-info`, `location ^~ /api/switch-lists`, `@kbi_err_*`, and `@swl_err_*` drops server-level `add_header` directives, copy the site's server-level security headers into the marked sections when installing from the live site file.

4. **CORS & `Cache-Control` ownership (single header guarantee):**
   - For proxied responses, the Node service emits `Access-Control-Allow-Origin` and `Vary: Origin`. Neither proxy location adds `Access-Control-Allow-Origin`.
   - For `/api/switch-lists`, `swl-location.conf` does **not** hide or add `Cache-Control`, so Node's `Cache-Control: public, max-age=3600` on `GET 200` and `Cache-Control: no-store` on `202`, `404`, `POST`, and errors pass through untouched. When a stored list is older than 30 days, a `GET` reaching Node still returns `200` (`public, max-age=3600`) with the stored list while Node queues a background refresh (at most once per 24 h per key). Body size is capped at `4k`.
   - For nginx-generated errors (`413` from `client_max_body_size`, `429` from `limit_req`, `502`/`504` on upstream failure or timeout), `proxy_intercept_errors` stays `off` and `error_page` routes to `@kbi_err_*` (`{"ok":false,"error":...}`) or `@swl_err_*` (`{"error":"limited"}`, etc., no `ok` field), where nginx is the sole emitter of JSON, `Cache-Control: no-store`, `Vary: Origin`, and `Access-Control-Allow-Origin` (omitted automatically when `$kbi_cors_origin` is empty).
