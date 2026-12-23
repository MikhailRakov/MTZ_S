package middleware

import "net/http"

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
