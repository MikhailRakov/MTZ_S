// Package impedanceproxy — прозрачный прокси от фронтенда MTZ_S к API сервиса
// MTZ_Phoenix (очередь impedance_queue: задачи расчёта импеданса Phoenix →
// Profiles.dat).
//
// Зачем прокси: MTZ_Phoenix API слушает на self-hosted раннере (порт 8082) и
// не авторизует пользователей; MTZ_S уже умеет проверять Firebase ID-токен и
// отдаёт фронтенд с того же origin, поэтому браузер обращается к
// /api/impedance/* без CORS и с проверкой сессии, а прокси снимает
// Authorization перед отправкой наверх.
//
// Маршруты (любой метод, путь /api/impedance/* проксируется как есть):
//
//	POST /api/impedance/tasks
//	GET  /api/impedance/tasks/{task_id}
//	GET  /api/impedance/tasks/{task_id}/result
//	GET  /api/impedance/tasks/{task_id}/events   (SSE)
package impedanceproxy

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"3dmtzinversionservice/pkg/logging"

	"github.com/julienschmidt/httprouter"
)

const (
	// MaxUploadBytes — максимальный размер загружаемого архива через прокси.
	MaxUploadBytes int64 = 1 << 30 // 1 GiB
	// uploadReadTimeout — сколько ждём медленный мобильный аплоад архива.
	uploadReadTimeout = 15 * time.Minute
	// defaultTimeout — таймаут обычных запросов статуса/результата.
	defaultTimeout = 60 * time.Second
)

// TokenVerifier проверяет Firebase ID-токен и возвращает UID пользователя.
type TokenVerifier func(ctx context.Context, idToken string) (uid string, err error)

// Proxy — HTTP-обработчик /api/impedance/*, пересылающий запросы в MTZ_Phoenix.
type Proxy struct {
	upstream  *url.URL
	transport *http.Transport
	verify    TokenVerifier
	logger    *logging.Logger
}

// New создаёт прокси. upstream — базовый адрес API MTZ_Phoenix, например
// http://host.docker.internal:8082 (пустая строка → прокси отвечает 503).
func New(upstream string, verify TokenVerifier, logger *logging.Logger) (*Proxy, error) {
	p := &Proxy{
		verify: verify,
		logger: logger,
		transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			MaxIdleConns:          32,
			IdleConnTimeout:       90 * time.Second,
			ResponseHeaderTimeout: defaultTimeout,
			ExpectContinueTimeout: 5 * time.Second,
		},
	}
	upstream = strings.TrimSpace(upstream)
	if upstream != "" {
		u, err := url.Parse(upstream)
		if err != nil || u.Scheme == "" || u.Host == "" {
			return nil, errors.New("impedanceproxy: некорректный URL MTZ_Phoenix: " + upstream)
		}
		u.Path = strings.TrimRight(u.Path, "/")
		p.upstream = u
	}
	return p, nil
}

// Enabled — настроен ли адрес апстрима.
func (p *Proxy) Enabled() bool { return p != nil && p.upstream != nil }

// Register вешает прокси на /api/impedance/* (GET/POST/OPTIONS).
func (p *Proxy) Register(router *httprouter.Router) {
	h := p.handle
	router.GET("/api/impedance/*filepath", h)
	router.POST("/api/impedance/*filepath", h)
	router.OPTIONS("/api/impedance/*filepath", h)
	router.PUT("/api/impedance/*filepath", h)
	router.DELETE("/api/impedance/*filepath", h)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// bearerToken вытаскивает ID-токен из заголовка Authorization.
func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(h) > len(prefix) && strings.EqualFold(h[:len(prefix)], prefix) {
		return strings.TrimSpace(h[len(prefix):])
	}
	return ""
}

func (p *Proxy) handle(w http.ResponseWriter, r *http.Request, _ httprouter.Params) {
	// CORS-preflight от браузера с другого origin (не должен требовать токена).
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if !p.Enabled() {
		writeErr(w, http.StatusServiceUnavailable, "Сервис обработки Phoenix не настроен (PHOENIX_API_URL)")
		return
	}
	// Авторизация: только владелец сессии может ставить/смотреть задачи.
	if p.verify == nil {
		writeErr(w, http.StatusUnauthorized, "Необходима авторизация")
		return
	}
	tok := bearerToken(r)
	if tok == "" {
		writeErr(w, http.StatusUnauthorized, "Необходима авторизация")
		return
	}
	uid, err := p.verify(r.Context(), tok)
	if err != nil || uid == "" {
		writeErr(w, http.StatusUnauthorized, "Недействительный токен")
		return
	}

	target := *p.upstream
	target.Path = strings.TrimRight(p.upstream.Path, "/") + r.URL.Path
	target.RawQuery = r.URL.RawQuery

	isUpload := r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tasks")
	isSSE := r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/events")

	// Сервер MTZ_S имеет ReadTimeout/WriteTimeout 15s — для долгого аплоада
	// архива с телефона и для SSE продлеваем дедлайны на уровне соединения.
	rc := http.NewResponseController(w)
	if isUpload || isSSE {
		_ = rc.SetReadDeadline(time.Now().Add(uploadReadTimeout))
		_ = rc.SetWriteDeadline(time.Now().Add(uploadReadTimeout))
	}

	body := io.Reader(r.Body)
	if isUpload {
		if r.ContentLength > MaxUploadBytes {
			writeErr(w, http.StatusRequestEntityTooLarge, "Архив больше 1 ГБ")
			return
		}
		body = http.MaxBytesReader(w, r.Body, MaxUploadBytes)
	}
	if r.Method == http.MethodGet || r.Method == http.MethodDelete || r.ContentLength == 0 {
		body = nil
	}

	out, err := http.NewRequestWithContext(r.Context(), r.Method, target.String(), body)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "не удалось сформировать запрос: "+err.Error())
		return
	}
	out.Header.Set("Content-Type", r.Header.Get("Content-Type"))
	if a := r.Header.Get("Accept"); a != "" {
		out.Header.Set("Accept", a)
	}
	out.ContentLength = r.ContentLength
	out.Header.Set("X-Forwarded-User", uid)

	start := time.Now()
	resp, err := p.transport.RoundTrip(out)
	if err != nil {
		if p.logger != nil {
			p.logger.Errorf("[IMPEDANCE PROXY] %s %s: апстрим недоступен: %v", r.Method, r.URL.Path, err)
		}
		writeErr(w, http.StatusBadGateway, "Сервис обработки Phoenix недоступен: "+err.Error())
		return
	}
	defer resp.Body.Close()

	for k, vv := range resp.Header {
		switch http.CanonicalHeaderKey(k) {
		case "Content-Type", "Content-Disposition", "Cache-Control", "X-Request-Id":
			for _, v := range vv {
				w.Header().Add(k, v)
			}
		}
	}
	if isSSE {
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
	}
	w.WriteHeader(resp.StatusCode)

	if isSSE {
		buf := make([]byte, 4096)
		for {
			n, rerr := resp.Body.Read(buf)
			if n > 0 {
				if _, werr := w.Write(buf[:n]); werr != nil {
					break
				}
				_ = rc.Flush()
			}
			if rerr != nil {
				break
			}
		}
	} else {
		_, _ = io.Copy(w, resp.Body)
	}
	if p.logger != nil {
		p.logger.Debugf("[IMPEDANCE PROXY] %s %s → %d (%.0f мс)", r.Method, r.URL.Path, resp.StatusCode, float64(time.Since(start).Milliseconds()))
	}
}
