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

func TestInspectQueuesCachedReusesFreshSnapshot(t *testing.T) {
	h := &handler{logger: logging.GetLogger()}
	// h.rabbit == nil: если кэш не сработает, вызов упадёт, поэтому
	// успешный возврат доказывает, что снимок взят из кэша.
	h.queueStats = &queueStatsSnapshot{
		queues: map[string]amqp.Queue{
			"calculation_tasks":        {Consumers: 2, Messages: 7},
			"phoenix_conversion_tasks": {Consumers: 1, Messages: 3},
		},
		at: time.Now(),
	}

	queues, err := h.inspectQueuesCached()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	calc := queues["calculation_tasks"]
	phoenix := queues["phoenix_conversion_tasks"]
	if calc.Consumers != 2 || calc.Messages != 7 {
		t.Fatalf("unexpected calculation snapshot: consumers=%d messages=%d", calc.Consumers, calc.Messages)
	}
	if phoenix.Consumers != 1 || phoenix.Messages != 3 {
		t.Fatalf("unexpected phoenix snapshot: consumers=%d messages=%d", phoenix.Consumers, phoenix.Messages)
	}
}

func TestBuildQueueStatsResponse(t *testing.T) {
	response := buildQueueStatsResponse(map[string]amqp.Queue{
		"calculation_tasks":        {Consumers: 2, Messages: 5},
		"phoenix_conversion_tasks": {Consumers: 1, Messages: 4},
	})

	if got := response["active_consumers"]; got != 2 {
		t.Fatalf("active_consumers = %v, want 2", got)
	}
	if got := response["messages_pending"]; got != 5 {
		t.Fatalf("messages_pending = %v, want 5", got)
	}
	if got := response["total_active_consumers"]; got != 3 {
		t.Fatalf("total_active_consumers = %v, want 3", got)
	}
	if got := response["total_messages_pending"]; got != 9 {
		t.Fatalf("total_messages_pending = %v, want 9", got)
	}
	queues, ok := response["queues"].(map[string]interface{})
	if !ok {
		t.Fatalf("queues has type %T, want map[string]interface{}", response["queues"])
	}
	phoenix, ok := queues["phoenix_conversion_tasks"].(map[string]interface{})
	if !ok {
		t.Fatalf("phoenix queue has type %T", queues["phoenix_conversion_tasks"])
	}
	if phoenix["messages_pending"] != 4 || phoenix["active_consumers"] != 1 {
		t.Fatalf("unexpected phoenix queue payload: %#v", phoenix)
	}
}
