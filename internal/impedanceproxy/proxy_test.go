package impedanceproxy

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/julienschmidt/httprouter"
)

func newRouter(p *Proxy) *httprouter.Router {
	r := httprouter.New()
	p.Register(r)
	return r
}

func TestProxyRoutesAndAuth(t *testing.T) {
	var gotPath, gotQuery, gotAuth, gotUser, gotBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		gotAuth = r.Header.Get("Authorization")
		gotUser = r.Header.Get("X-Forwarded-User")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"task_id":"t1","status":"pending"}`)
	}))
	defer upstream.Close()

	verify := func(_ context.Context, tok string) (string, error) {
		if tok != "good" {
			return "", context.Canceled
		}
		return "uid-1", nil
	}
	p, err := New(upstream.URL+"/", verify, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := newRouter(p)

	// Без токена → 401, апстрим не дёргается.
	req := httptest.NewRequest(http.MethodPost, "/api/impedance/tasks", strings.NewReader("x"))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("без токена: %d", rec.Code)
	}
	// Плохой токен → 401.
	req = httptest.NewRequest(http.MethodGet, "/api/impedance/tasks/t1", nil)
	req.Header.Set("Authorization", "Bearer bad")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("плохой токен: %d", rec.Code)
	}

	// Успешный проксинг POST с телом.
	req = httptest.NewRequest(http.MethodPost, "/api/impedance/tasks?x=1", strings.NewReader(`{"input_path":"s3://b/k"}`))
	req.Header.Set("Authorization", "Bearer good")
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST: %d %s", rec.Code, rec.Body.String())
	}
	if gotPath != "/api/impedance/tasks" || gotQuery != "x=1" {
		t.Fatalf("path=%q query=%q", gotPath, gotQuery)
	}
	if gotAuth != "" {
		t.Fatalf("Authorization не должен уходить наверх: %q", gotAuth)
	}
	if gotUser != "uid-1" {
		t.Fatalf("X-Forwarded-User=%q", gotUser)
	}
	if gotBody != `{"input_path":"s3://b/k"}` {
		t.Fatalf("body=%q", gotBody)
	}
	var resp map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || resp["task_id"] != "t1" {
		t.Fatalf("ответ: %s", rec.Body.String())
	}

	// GET без тела доходит.
	req = httptest.NewRequest(http.MethodGet, "/api/impedance/tasks/t1", nil)
	req.Header.Set("Authorization", "Bearer good")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated || gotBody != "" {
		t.Fatalf("GET: %d body=%q", rec.Code, gotBody)
	}
}

func TestProxyUnavailableAndBadConfig(t *testing.T) {
	if _, err := New("://bad", nil, nil); err == nil {
		t.Fatal("ожидали ошибку на некорректный URL")
	}
	p, err := New("", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/impedance/tasks/x", nil)
	rec := httptest.NewRecorder()
	newRouter(p).ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("без апстрима: %d", rec.Code)
	}

	// Недоступный апстрим → 502.
	dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := dead.URL
	dead.Close()
	p2, err := New(deadURL, func(context.Context, string) (string, error) { return "u", nil }, nil)
	if err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/api/impedance/tasks/x", nil)
	req.Header.Set("Authorization", "Bearer t")
	rec = httptest.NewRecorder()
	newRouter(p2).ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("мёртвый апстрим: %d", rec.Code)
	}
}

func TestProxyOptionsAndSSE(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "event: status\ndata: {\"status\":\"pending\"}\n\n")
	}))
	defer upstream.Close()
	p, _ := New(upstream.URL, func(context.Context, string) (string, error) { return "u", nil }, nil)
	router := newRouter(p)

	req := httptest.NewRequest(http.MethodOptions, "/api/impedance/tasks", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("options: %d %v", rec.Code, rec.Header())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/impedance/tasks/t1/events", nil)
	req.Header.Set("Authorization", "Bearer t")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "event: status") {
		t.Fatalf("sse: %d %s", rec.Code, rec.Body.String())
	}
}
