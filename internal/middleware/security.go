package middleware

import "net/http"

// contentSecurityPolicy ограничивает источники скриптов, стилей, картинок и
// сетевых запросов. 'unsafe-inline' для script-src/style-src пока необходим:
// в index.html/dashboard.html/coarse-generator.html есть инлайн-скрипты, а в
// разметке — инлайн-стили. Внешние источники — только те, что реально
// используются: Firebase JS SDK (gstatic), three.js (jsdelivr), JSZip и
// FileSaver (cdnjs). connect-src покрывает Firebase Auth (googleapis/google.com,
// firebaseapp.com), а также cdnjs — иначе DevTools не сможет подгрузить .map-файлы
// подключённых оттуда библиотек (FileSaver/JSZip) и браузер напишет CSP-ошибку.
// frame-src нужен для signInWithPopup: Firebase Auth создаёт скрытый iframe на
// https://<project>.firebaseapp.com/__/auth/iframe и открывает popup-окно
// (accounts.google.com) — без явного frame-src они блокируются default-src 'self'.
const contentSecurityPolicy = "default-src 'self'; " +
	"script-src 'self' 'unsafe-inline' https://www.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://apis.google.com; " +
	"style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob: https://*.googleusercontent.com; " +
	"font-src 'self' data:; " +
	"connect-src 'self' https://*.googleapis.com https://*.google.com https://*.gstatic.com https://*.firebaseapp.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com; " +
	"frame-src 'self' https://*.firebaseapp.com https://*.google.com https://*.googleapis.com; " +
	"worker-src 'self' blob:; " +
	"object-src 'none'; " +
	"base-uri 'self'; " +
	"form-action 'self'; " +
	"frame-ancestors 'none'"

// SecurityHeaders добавляет базовые защитные HTTP-заголовки ко всем ответам:
// запрет MIME-sniffing, запрет встраивания в iframe, политику Referer и
// отключение неиспользуемых браузерных API. Заголовки выставляются до
// вызова следующего обработчика, поэтому попадают и в ответы с ошибками.
func SecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
		next.ServeHTTP(w, r)
	})
}

// PathRateLimit применяет limiter только к запросам, для которых shouldLimit
// возвращает true. Остальные запросы (например, статические JS/CSS, которых
// на одной странице десятки) проходят без ограничения.
func PathRateLimit(limiter *RateLimiter, shouldLimit func(*http.Request) bool, userKey func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		limited := limiter.MiddlewareHTTP(userKey)(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if shouldLimit(r) {
				limited.ServeHTTP(w, r)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
