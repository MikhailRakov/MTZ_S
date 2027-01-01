package middleware

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRateLimiterAllowsUpToLimit(t *testing.T) {
	rl := NewRateLimiter(2, time.Minute)
	defer rl.Stop()

	if !rl.Allow("uid:1") {
		t.Fatal("first request must be allowed")
	}
	if !rl.Allow("uid:1") {
		t.Fatal("second request must be allowed")
	}
	if rl.Allow("uid:1") {
		t.Fatal("third request must be rejected")
	}
	if rl.GetRemaining("uid:1") != 0 {
		t.Fatalf("GetRemaining = %d, want 0", rl.GetRemaining("uid:1"))
	}
	if rl.RetryAfter("uid:1") <= 0 {
		t.Fatal("RetryAfter must be positive when limit exceeded")
	}
	// Другой ключ не затронут
	if !rl.Allow("uid:2") {
		t.Fatal("other key must not be limited")
	}
}

func TestRateLimiterEmptyKeyIsNotBypassed(t *testing.T) {
	rl := NewRateLimiter(1, time.Minute)
	defer rl.Stop()

	if !rl.Allow("") {
		t.Fatal("first empty-key request must be allowed")
	}
	if rl.Allow("") {
		t.Fatal("second empty-key request must be rejected")
	}
}

func TestRateLimiterMiddlewareHTTPHeadersAndFallbackToIP(t *testing.T) {
	rl := NewRateLimiter(1, time.Minute)
	defer rl.Stop()

	handler := rl.MiddlewareHTTP(func(*http.Request) string { return "" })(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/users/self/solutions", nil)
	req.RemoteAddr = "203.0.113.7:12345"
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("first status = %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("X-RateLimit-Limit"); got != "1" {
		t.Fatalf("X-RateLimit-Limit = %q, want %q", got, "1")
	}

	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("second status = %d, want 429", rec2.Code)
	}
	if rec2.Header().Get("Retry-After") == "" || rec2.Header().Get("Retry-After")[0] < '1' || rec2.Header().Get("Retry-After")[0] > '9' {
		t.Fatalf("Retry-After = %q, want positive number", rec2.Header().Get("Retry-After"))
	}
}

func TestClientIPDirectClientIgnoresForwardedHeaders(t *testing.T) {
	t.Setenv("TRUSTED_PROXIES", "")
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "203.0.113.7:12345"
	req.Header.Set("X-Forwarded-For", "1.2.3.4")
	req.Header.Set("X-Real-IP", "5.6.7.8")
	if got := ClientIP(req); got != "203.0.113.7" {
		t.Fatalf("ClientIP = %q, want direct address 203.0.113.7", got)
	}
}

func TestClientIPBehindTrustedProxy(t *testing.T) {
	t.Setenv("TRUSTED_PROXIES", "")
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	// Запрос пришёл от docker-шлюза (reverse-proxy на хосте).
	req.RemoteAddr = "172.18.0.1:54321"
	// Клиент подделал свой XFF слева; прокси дописал реальный IP справа.
	req.Header.Set("X-Forwarded-For", "1.2.3.4, 198.51.100.23")
	if got := ClientIP(req); got != "198.51.100.23" {
		t.Fatalf("ClientIP = %q, want rightmost proxy-appended 198.51.100.23", got)
	}

	req.Header.Set("X-Real-IP", "198.51.100.24")
	if got := ClientIP(req); got != "198.51.100.24" {
		t.Fatalf("ClientIP = %q, want X-Real-IP 198.51.100.24", got)
	}

	// Невалидный X-Real-IP не принимается — падаем на XFF/RemoteAddr.
	req.Header.Set("X-Real-IP", "not-an-ip")
	req.Header.Del("X-Forwarded-For")
	if got := ClientIP(req); got != "172.18.0.1" {
		t.Fatalf("ClientIP = %q, want proxy address 172.18.0.1", got)
	}
}

func TestClientIPTrustedProxiesEnv(t *testing.T) {
	t.Setenv("TRUSTED_PROXIES", "none")
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.0.0.5:1234"
	req.Header.Set("X-Forwarded-For", "198.51.100.23")
	if got := ClientIP(req); got != "10.0.0.5" {
		t.Fatalf("ClientIP = %q, want 10.0.0.5 when proxy trust disabled", got)
	}
}

func TestSecurityHeaders(t *testing.T) {
	h := SecurityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))

	want := map[string]string{
		"X-Content-Type-Options":     "nosniff",
		"X-Frame-Options":            "DENY",
		"Referrer-Policy":            "strict-origin-when-cross-origin",
		"Cross-Origin-Opener-Policy": "same-origin-allow-popups",
	}
	for k, v := range want {
		if got := rec.Header().Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
	csp := rec.Header().Get("Content-Security-Policy")
	for _, part := range []string{
		"default-src 'self'",
		"object-src 'none'",
		"base-uri 'self'",
		"frame-ancestors 'none'",
		"worker-src 'self' blob:",
		"https://www.gstatic.com",
		"frame-src 'self' https://*.firebaseapp.com https://*.google.com https://*.googleapis.com",
		"connect-src 'self' https://*.googleapis.com https://*.google.com https://*.gstatic.com https://*.firebaseapp.com",
	} {
		if !strings.Contains(csp, part) {
			t.Errorf("CSP %q must contain %q", csp, part)
		}
	}
}
