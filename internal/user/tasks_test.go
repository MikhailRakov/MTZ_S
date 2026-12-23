package user

import (
	"testing"
	"time"

	"3dmtzinversionservice/internal/rabbitmq"
)

func TestTaskStatusFromProgress(t *testing.T) {
	cases := []struct {
		name     string
		progress taskProgress
		status   TaskStatus
		terminal bool
		ok       bool
	}{
		{"queued", taskProgress{Status: "queued"}, TaskStatusPending, false, true},
		{"running", taskProgress{Status: "running"}, TaskStatusProcessing, false, true},
		{"completed", taskProgress{Status: "completed"}, TaskStatusCompleted, true, true},
		{"failed", taskProgress{Status: "failed"}, TaskStatusFailed, true, true},
		{"retry", taskProgress{Status: "failed", WillRetry: true}, TaskStatusPending, false, true},
		{"unknown", taskProgress{Status: "something"}, "", false, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, terminal, ok := taskStatusFromProgress(tc.progress)
			if status != tc.status || terminal != tc.terminal || ok != tc.ok {
				t.Fatalf("got (%q, %v, %v), want (%q, %v, %v)",
					status, terminal, ok, tc.status, tc.terminal, tc.ok)
			}
		})
	}
}

func TestQueuePositionOrdersTasksByQueueOrderAndID(t *testing.T) {
	queued := []taskRecord{
		{ID: "b", Task: Task{Queue: rabbitmq.QueueCalculation, QueueOrder: 200}},
		{ID: "phoenix", Task: Task{Queue: rabbitmq.QueuePhoenixConversion, QueueOrder: 50}},
		{ID: "a", Task: Task{Queue: rabbitmq.QueueCalculation, QueueOrder: 100}},
		{ID: "c", Task: Task{Queue: rabbitmq.QueueCalculation, QueueOrder: 200}},
	}

	if got := queuePosition("b", rabbitmq.QueueCalculation, queued); got != 2 {
		t.Fatalf("position of b = %d, want 2", got)
	}
	if got := queuePosition("c", rabbitmq.QueueCalculation, queued); got != 3 {
		t.Fatalf("position of c = %d, want 3", got)
	}
	if got := queuePosition("phoenix", rabbitmq.QueuePhoenixConversion, queued); got != 1 {
		t.Fatalf("position of phoenix = %d, want 1", got)
	}
}

func TestTaskQueueNameRestoresLegacyQueue(t *testing.T) {
	if got := taskQueueName(Task{S3FileKey: "users/u/solutions/s/raw/data.zip"}); got != rabbitmq.QueuePhoenixConversion {
		t.Fatalf("legacy raw queue = %q", got)
	}
	if got := taskQueueName(Task{S3FileKey: "users/u/solutions/s/solution_data.zip"}); got != rabbitmq.QueueCalculation {
		t.Fatalf("legacy calculation queue = %q", got)
	}
	if got := taskQueueName(Task{Queue: rabbitmq.QueuePhoenixConversion}); got != rabbitmq.QueuePhoenixConversion {
		t.Fatalf("explicit queue = %q", got)
	}
}

func TestTaskOrderMicrosSupportsLegacySeconds(t *testing.T) {
	legacy := Task{CreatedAt: 1700000000}
	if got, want := taskOrderMicros(legacy), int64(1700000000)*int64(time.Second/time.Microsecond); got != want {
		t.Fatalf("legacy order = %d, want %d", got, want)
	}
	if got := taskOrderMicros(Task{CreatedAt: 1, QueueOrder: 42}); got != 42 {
		t.Fatalf("explicit queue order = %d, want 42", got)
	}
}
