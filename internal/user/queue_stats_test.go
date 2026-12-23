package user

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"3dmtzinversionservice/pkg/logging"

	amqp "github.com/rabbitmq/amqp091-go"
)

func TestGetQueueStatsWithoutRabbit(t *testing.T) {
	h := &handler{logger: logging.GetLogger()}
	req := httptest.NewRequest(http.MethodGet, "/api/system/stats", nil)
	rec := httptest.NewRecorder()

	h.GetQueueStats(rec, req, nil)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusServiceUnavailable)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store, no-cache, must-revalidate" {
		t.Fatalf("Cache-Control = %q", got)
	}

	var body struct {
		ActiveConsumers int  `json:"active_consumers"`
		QueueReady      bool `json:"queue_ready"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if body.QueueReady {
		t.Fatal("queue_ready = true without RabbitMQ")
	}
	if body.ActiveConsumers != 0 {
		t.Fatalf("active_consumers = %d, want 0", body.ActiveConsumers)
	}
}

func TestInspectQueueCachedReusesFreshSnapshot(t *testing.T) {
	h := &handler{logger: logging.GetLogger()}
	// h.rabbit == nil: если кэш не сработает, вызов упадёт, поэтому
	// успешный возврат доказывает, что снимок взят из кэша.
	h.queueStats = &queueStatsSnapshot{
		queue: amqp.Queue{Consumers: 2, Messages: 7},
		at:    time.Now(),
	}

	q, err := h.inspectQueueCached()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if q.Consumers != 2 || q.Messages != 7 {
		t.Fatalf("unexpected snapshot: consumers=%d messages=%d", q.Consumers, q.Messages)
	}
}
