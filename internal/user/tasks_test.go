package user

import (
	"context"
	"errors"
	"testing"
	"time"

	"3dmtzinversionservice/internal/rabbitmq"

	"google.golang.org/grpc/codes"
	grpcstatus "google.golang.org/grpc/status"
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

func TestIsContextCanceled(t *testing.T) {
	if !isContextCanceled(context.Canceled) {
		t.Fatal("context.Canceled must be detected")
	}
	if !isContextCanceled(context.DeadlineExceeded) {
		t.Fatal("context.DeadlineExceeded must be detected")
	}
	if !isContextCanceled(grpcstatus.Error(codes.Canceled, "canceled")) {
		t.Fatal("grpc Canceled must be detected")
	}
	if isContextCanceled(errors.New("payload is missing")) {
		t.Fatal("unrelated error must not be treated as cancellation")
	}
	if isContextCanceled(nil) {
		t.Fatal("nil must not be treated as cancellation")
	}
}
