package middleware

import (
	"math"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/julienschmidt/httprouter"
)

// RateLimiter хранит информацию о запросах (по IP или по пользователю)
// в окне фиксированной длины: не более maxRequests запросов за window.
type RateLimiter struct {
	mu       sync.Mutex
	requests map[string]*userLimit

	// Настройки лимитов
	maxRequests int           // Максимальное количество запросов
	window      time.Duration // Временное окно

	// Cleanup
	cleanupInterval time.Duration
	stopCleanup     chan struct{}
	stopOnce        sync.Once
}

// userLimit хранит информацию о запросах конкретного ключа (IP/UID)
type userLimit struct {
	tokens    int       // Оставшиеся токены
	lastReset time.Time // Время последнего сброса
}

// NewRateLimiter создает новый rate limiter
// maxRequests - максимальное количество запросов в окне
// window - временное окно (например, 1 минута)
func NewRateLimiter(maxRequests int, window time.Duration) *RateLimiter {
	if maxRequests <= 0 {
		maxRequests = 1
	}
	if window <= 0 {
		window = time.Minute
	}
	rl := &RateLimiter{
		requests:        make(map[string]*userLimit),
		maxRequests:     maxRequests,
		window:          window,
		cleanupInterval: window, // Очистка старых записей раз в окно
		stopCleanup:     make(chan struct{}),
	}

	// Запускаем фоновую очистку
	go rl.cleanup()

	return rl
}

// Allow проверяет, разрешен ли запрос для данного ключа.
func (rl *RateLimiter) Allow(key string) bool {
	if key == "" {
		// Пустой ключ не должен давать неограниченный доступ
		key = "anonymous"
	}

	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := time.Now()

	limit, exists := rl.requests[key]
	if !exists || now.Sub(limit.lastReset) > rl.window {
		rl.requests[key] = &userLimit{
			tokens:    rl.maxRequests - 1,
			lastReset: now,
		}
		return true
	}

	if limit.tokens > 0 {
		limit.tokens--
		return true
	}
	return false
}

// GetRemaining возвращает количество оставшихся запросов для ключа.
func (rl *RateLimiter) GetRemaining(key string) int {
	if key == "" {
		key = "anonymous"
	}
	rl.mu.Lock()
	defer rl.mu.Unlock()

	limit, exists := rl.requests[key]
	if !exists {
		return rl.maxRequests
	}
	if time.Since(limit.lastReset) > rl.window {
		return rl.maxRequests
	}
	if limit.tokens < 0 {
		return 0
	}
	return limit.tokens
}

// RetryAfter возвращает, через сколько секунд окно лимита сбросится.
func (rl *RateLimiter) RetryAfter(key string) time.Duration {
	if key == "" {
		key = "anonymous"
	}
	rl.mu.Lock()
	defer rl.mu.Unlock()

	limit, exists := rl.requests[key]
	if !exists {
		return 0
	}
	left := rl.window - time.Since(limit.lastReset)
	if left < 0 {
		return 0
	}
	return left
}

// cleanup периодически удаляет устаревшие записи
func (rl *RateLimiter) cleanup() {
	ticker := time.NewTicker(rl.cleanupInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			rl.mu.Lock()
			now := time.Now()
			for key, limit := range rl.requests {
				if now.Sub(limit.lastReset) > rl.window*2 {
					delete(rl.requests, key)
				}
			}
			rl.mu.Unlock()
		case <-rl.stopCleanup:
			return
		}
	}
}

// Stop останавливает фоновую очистку (безопасно вызывать несколько раз).
func (rl *RateLimiter) Stop() {
	rl.stopOnce.Do(func() {
		close(rl.stopCleanup)
	})
}

// defaultTrustedProxyCIDRs — диапазоны, из которых на сервер попадают запросы
// от локального reverse-proxy (nginx на хосте) при публикации порта только
// на loopback и от docker-шлюза (172.16.0.0/12). Только для этих адресов
// доверяем X-Real-IP / X-Forwarded-For: прямой клиент подделать заголовок не
// может, а прокси проставляет реальный IP клиента.
var defaultTrustedProxyCIDRs = []string{
	"127.0.0.0/8",
	"::1/128",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
}

// trustedProxyNets читает TRUSTED_PROXIES (список IP/CIDR через запятую;
// "none" отключает доверие к прокси). Если переменная не задана,
// используются defaultTrustedProxyCIDRs.
func trustedProxyNets() []*net.IPNet {
	raw := strings.TrimSpace(os.Getenv("TRUSTED_PROXIES"))
	list := defaultTrustedProxyCIDRs
	if raw != "" {
		if strings.EqualFold(raw, "none") {
			return nil
		}
		list = nil
		for _, part := range strings.Split(raw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				list = append(list, p)
			}
		}
	}
	nets := make([]*net.IPNet, 0, len(list))
	for _, item := range list {
		if !strings.Contains(item, "/") {
			if ip := net.ParseIP(item); ip != nil {
				if ip.To4() != nil {
					item += "/32"
				} else {
					item += "/128"
				}
			}
		}
		if _, cidr, err := net.ParseCIDR(item); err == nil {
			nets = append(nets, cidr)
		}
	}
	return nets
}

func isTrustedProxy(ip net.IP) bool {
	if ip == nil {
		return false
	}
	for _, n := range trustedProxyNets() {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

// ClientIP возвращает IP клиента для rate limiting. Для запросов от
// доверенного reverse-proxy (см. trustedProxyNets) берётся X-Real-IP или
// крайний правый валидный адрес из X-Forwarded-For — прокси дописывает его
// сам, поэтому подменить его клиенту нельзя. Для остальных соединений
// заголовки игнорируются (клиент может прислать что угодно).
func ClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(host)
	if ip == nil {
		if host != "" {
			return host
		}
		return "unknown"
	}
	if isTrustedProxy(ip) {
		if v := strings.TrimSpace(r.Header.Get("X-Real-IP")); v != "" {
			if p := net.ParseIP(v); p != nil {
				return p.String()
			}
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			// Идём справа налево: адрес, дописанный нашим прокси, — крайний
			// справа; левые элементы могли прислать сами клиенты.
			for i := len(parts) - 1; i >= 0; i-- {
				if p := net.ParseIP(strings.TrimSpace(parts[i])); p != nil {
					return p.String()
				}
			}
		}
	}
	return ip.String()
}

func (rl *RateLimiter) keyFor(r *http.Request, getUserID func(*http.Request) string) string {
	if getUserID != nil {
		if key := getUserID(r); key != "" {
			return key
		}
	}
	return "ip:" + ClientIP(r)
}

// MiddlewareHTTP оборачивает обычный http.Handler: лимит проверяется по
// ключу из getUserID (например, UID из проверенного токена), а если ключа
// нет — по IP клиента. Пустой ключ больше не пропускается без проверки.
func (rl *RateLimiter) MiddlewareHTTP(getUserID func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			key := rl.keyFor(r, getUserID)
			if !rl.Allow(key) {
				writeRateLimited(w, rl, key)
				return
			}
			w.Header().Set("X-RateLimit-Limit", strconv.Itoa(rl.maxRequests))
			w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(rl.GetRemaining(key)))
			next.ServeHTTP(w, r)
		})
	}
}

func writeRateLimited(w http.ResponseWriter, rl *RateLimiter, key string) {
	retryAfter := int(math.Ceil(rl.RetryAfter(key).Seconds()))
	if retryAfter < 1 {
		retryAfter = 1
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-RateLimit-Limit", strconv.Itoa(rl.maxRequests))
	w.Header().Set("X-RateLimit-Remaining", "0")
	w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	w.WriteHeader(http.StatusTooManyRequests)
	_, _ = w.Write([]byte(`{"error":"rate limit exceeded","message":"too many requests, please try again later"}`))
}

// Middleware для интеграции с httprouter (совместимость с прежним API).
func (rl *RateLimiter) Middleware(getUserID func(r *http.Request) string) func(httprouter.Handle) httprouter.Handle {
	return func(next httprouter.Handle) httprouter.Handle {
		return func(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
			key := rl.keyFor(r, getUserID)
			if !rl.Allow(key) {
				writeRateLimited(w, rl, key)
				return
			}
			w.Header().Set("X-RateLimit-Limit", strconv.Itoa(rl.maxRequests))
			w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(rl.GetRemaining(key)))

			next(w, r, ps)
		}
	}
}
