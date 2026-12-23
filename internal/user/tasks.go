package user

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"3dmtzinversionservice/internal/rabbitmq"

	"cloud.google.com/go/firestore"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"google.golang.org/api/iterator"
	"google.golang.org/grpc/codes"
	grpcstatus "google.golang.org/grpc/status"
)

// TaskStatus представляет статус задачи
type TaskStatus string

const (
	TaskStatusPending    TaskStatus = "pending"
	TaskStatusProcessing TaskStatus = "processing"
	TaskStatusCompleted  TaskStatus = "completed"
	TaskStatusFailed     TaskStatus = "failed"
)

const (
	// maxActiveTasksPerUser — жёсткий лимит: один пользователь может иметь
	// только одну незавершённую задачу одновременно (в любой из очередей).
	maxActiveTasksPerUser = 1

	// taskOrphanTimeout защищает от вечно занятого слота, если сервер упал
	// между созданием задачи и записью status.json. Обычная задача всегда
	// получает status.json до публикации в RabbitMQ.
	taskOrphanTimeout = 10 * time.Minute

	maxStatusJSONSize = 128 << 10
)

// errTaskInProgress возвращается при попытке создать вторую активную задачу.
var errTaskInProgress = errors.New("user already has an active task")

// Task представляет задачу в Firestore
type Task struct {
	UserID     string     `firestore:"user_id"`
	SolutionID string     `firestore:"solution_id"`
	S3FileKey  string     `firestore:"s3_file_key"`
	Status     TaskStatus `firestore:"status"`
	Queue      string     `firestore:"queue,omitempty"`
	QueueOrder int64      `firestore:"queue_order,omitempty"`
	CreatedAt  int64      `firestore:"created_at"`
	UpdatedAt  int64      `firestore:"updated_at"`
}

// taskRecord — задача вместе с ID документа Firestore. ID не хранится в
// самом документе, но нужен для tie-breaker при одинаковом времени постановки.
type taskRecord struct {
	ID string
	Task
}

// taskProgress — минимально необходимое представление status.json из S3.
type taskProgress struct {
	TaskID    string `json:"task_id"`
	Status    string `json:"status"`
	WillRetry bool   `json:"will_retry"`
	UpdatedAt string `json:"updated_at"`
}

func isTerminalTaskStatus(status TaskStatus) bool {
	return status == TaskStatusCompleted || status == TaskStatusFailed
}

func taskQueueName(t Task) string {
	if t.Queue != "" {
		return t.Queue
	}
	// Старые записи не содержали поле queue. Raw-загрузка Phoenix всегда
	// кладёт вход в .../raw/, поэтому очередь можно восстановить.
	if strings.Contains(t.S3FileKey, "/raw/") {
		return rabbitmq.QueuePhoenixConversion
	}
	return rabbitmq.QueueCalculation
}

func taskOrderMicros(t Task) int64 {
	if t.QueueOrder > 0 {
		return t.QueueOrder
	}
	if t.CreatedAt > 0 {
		// Старые задачи хранили created_at в секундах.
		return t.CreatedAt * int64(time.Second/time.Microsecond)
	}
	return 0
}

// GetActiveTasksCount возвращает количество активных задач пользователя.
func (h *handler) GetActiveTasksCount(ctx context.Context, userID string) (int, error) {
	active, err := h.reconcileUserActiveTasks(ctx, userID)
	if err != nil {
		return 0, err
	}
	return len(active), nil
}

// isContextCanceled сообщает, что ошибка вызвана отменой или таймаутом
// контекста запроса (браузер прервал опрос/навигацию). Такие ошибки — норма,
// их не нужно логировать как warning.
func isContextCanceled(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	if code := grpcstatus.Code(err); code == codes.Canceled || code == codes.DeadlineExceeded {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "context canceled") || strings.Contains(msg, "context deadline exceeded")
}

// getActiveTaskSlot возвращает задачу, занимающую персональный слот
// active_tasks/{uid}. Слот — единственный источник истины для лимита:
// старые pending-записи в коллекции tasks без слота не блокируют пользователя.
func (h *handler) getActiveTaskSlot(ctx context.Context, userID string) (*taskRecord, error) {
	client, err := h.firebaseApp.Firestore(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get Firestore client: %w", err)
	}
	defer client.Close()

	activeSnap, err := client.Collection("active_tasks").Doc(userID).Get(ctx)
	if err != nil {
		if grpcstatus.Code(err) == codes.NotFound {
			return nil, nil
		}
		return nil, fmt.Errorf("failed to read active task slot: %w", err)
	}
	var active struct {
		TaskID string `firestore:"task_id"`
	}
	if err := activeSnap.DataTo(&active); err != nil || active.TaskID == "" {
		// Пустой или повреждённый слот — освобождаем.
		_ = h.clearOrphanActiveLock(ctx, userID)
		return nil, nil
	}

	taskSnap, err := client.Collection("tasks").Doc(active.TaskID).Get(ctx)
	if err != nil {
		if grpcstatus.Code(err) == codes.NotFound {
			_ = h.clearOrphanActiveLock(ctx, userID)
			return nil, nil
		}
		return nil, fmt.Errorf("failed to read active task %s: %w", active.TaskID, err)
	}
	var task Task
	if err := taskSnap.DataTo(&task); err != nil {
		return nil, fmt.Errorf("failed to decode active task %s: %w", active.TaskID, err)
	}
	if isTerminalTaskStatus(task.Status) {
		_ = h.clearOrphanActiveLock(ctx, userID)
		return nil, nil
	}
	return &taskRecord{ID: active.TaskID, Task: task}, nil
}

// CreateTask сохраняет прежнюю сигнатуру для расчётной очереди.
func (h *handler) CreateTask(ctx context.Context, userID, solutionID, s3FileKey string, timestamp int64) (string, error) {
	return h.CreateTaskWithQueue(ctx, userID, solutionID, s3FileKey, rabbitmq.QueueCalculation, timestamp)
}

// CreateTaskWithQueue атомарно создаёт задачу и занимает персональный слот
// active_tasks/{uid}. Транзакция исключает гонку двух одновременных загрузок
// одного пользователя.
func (h *handler) CreateTaskWithQueue(ctx context.Context, userID, solutionID, s3FileKey, queue string, timestamp int64) (string, error) {
	client, err := h.firebaseApp.Firestore(ctx)
	if err != nil {
		return "", fmt.Errorf("failed to get Firestore client: %w", err)
	}
	defer client.Close()

	tasksCollection := client.Collection("tasks")
	newTaskRef := tasksCollection.NewDoc()
	activeRef := client.Collection("active_tasks").Doc(userID)
	if queue == "" {
		queue = rabbitmq.QueueCalculation
	}
	if timestamp == 0 {
		timestamp = time.Now().Unix()
	}
	queueOrder := time.Now().UnixMicro()

	taskData := map[string]interface{}{
		"user_id":     userID,
		"solution_id": solutionID,
		"s3_file_key": s3FileKey,
		"status":      TaskStatusPending,
		"queue":       queue,
		"queue_order": queueOrder,
		"created_at":  timestamp,
		"updated_at":  timestamp,
	}

	err = client.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		snap, err := tx.Get(activeRef)
		if err != nil && grpcstatus.Code(err) != codes.NotFound {
			return fmt.Errorf("failed to check active task: %w", err)
		}
		replaceStaleSlot := false
		if err == nil && snap.Exists() {
			var active struct {
				TaskID string `firestore:"task_id"`
			}
			_ = snap.DataTo(&active)
			if active.TaskID != "" {
				taskSnap, terr := tx.Get(tasksCollection.Doc(active.TaskID))
				if terr == nil {
					var existing Task
					if derr := taskSnap.DataTo(&existing); derr == nil && !isTerminalTaskStatus(existing.Status) {
						return errTaskInProgress
					}
				} else if grpcstatus.Code(terr) != codes.NotFound {
					return fmt.Errorf("failed to check active task %s: %w", active.TaskID, terr)
				}
			}
			// Слот ссылается на удалённую или уже завершённую задачу.
			replaceStaleSlot = true
		}

		if err := tx.Create(newTaskRef, taskData); err != nil {
			return fmt.Errorf("failed to create task: %w", err)
		}
		slotData := map[string]interface{}{
			"task_id":     newTaskRef.ID,
			"user_id":     userID,
			"solution_id": solutionID,
			"queue":       queue,
			"created_at":  timestamp,
		}
		if replaceStaleSlot {
			if err := tx.Set(activeRef, slotData); err != nil {
				return fmt.Errorf("failed to reserve active task slot: %w", err)
			}
		} else if err := tx.Create(activeRef, slotData); err != nil {
			return fmt.Errorf("failed to reserve active task slot: %w", err)
		}
		return nil
	})
	if err != nil {
		return "", err
	}

	return newTaskRef.ID, nil
}

// GetLatestTask возвращает последнюю задачу решения (по created_at).
// Сортировка выполняется в коде, а не запросом: порядок по полю после
// двух фильтров равенства потребовал бы составного индекса Firestore.
func (h *handler) GetLatestTask(ctx context.Context, userID, solutionID string) (*Task, error) {
	client, err := h.firebaseApp.Firestore(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get Firestore client: %w", err)
	}
	defer client.Close()

	iter := client.Collection("tasks").
		Where("user_id", "==", userID).
		Where("solution_id", "==", solutionID).
		Documents(ctx)
	defer iter.Stop()

	var best *Task
	for {
		doc, err := iter.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("failed to iterate tasks: %w", err)
		}
		var t Task
		if err := doc.DataTo(&t); err != nil {
			continue
		}
		if best == nil || t.CreatedAt > best.CreatedAt {
			candidate := t
			best = &candidate
		}
	}
	if best == nil {
		return nil, fmt.Errorf("no tasks found for solution %s", solutionID)
	}
	return best, nil
}

// UpdateTaskStatus обновляет статус задачи
func (h *handler) UpdateTaskStatus(ctx context.Context, taskID string, status TaskStatus) error {
	return h.updateTaskStatus(ctx, taskID, status, "", "")
}

func (h *handler) updateTaskStatus(ctx context.Context, taskID string, status TaskStatus, expectedUID, expectedSolutionID string) error {
	client, err := h.firebaseApp.Firestore(ctx)
	if err != nil {
		return fmt.Errorf("failed to get Firestore client: %w", err)
	}
	defer client.Close()

	taskRef := client.Collection("tasks").Doc(taskID)
	err = client.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		snap, err := tx.Get(taskRef)
		if err != nil {
			return err
		}
		var task Task
		if err := snap.DataTo(&task); err != nil {
			return err
		}
		if expectedUID != "" && task.UserID != expectedUID {
			return nil
		}
		if expectedSolutionID != "" && task.SolutionID != expectedSolutionID {
			return nil
		}

		var activeRef *firestore.DocumentRef
		shouldRelease := false
		if isTerminalTaskStatus(status) {
			activeRef = client.Collection("active_tasks").Doc(task.UserID)
			activeSnap, err := tx.Get(activeRef)
			if err != nil {
				if grpcstatus.Code(err) != codes.NotFound {
					return err
				}
			} else if activeSnap.Exists() {
				var active struct {
					TaskID string `firestore:"task_id"`
				}
				if err := activeSnap.DataTo(&active); err != nil {
					return err
				}
				shouldRelease = active.TaskID == taskID
			}
		}

		// Все чтения транзакции должны быть выполнены до первой записи.
		if err := tx.Update(taskRef, []firestore.Update{
			{Path: "status", Value: status},
			{Path: "updated_at", Value: time.Now().Unix()},
		}); err != nil {
			return err
		}
		if shouldRelease {
			return tx.Delete(activeRef)
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("failed to update task status: %w", err)
	}

	return nil
}

// reconcileUserActiveTasks сверяет единственную активную задачу пользователя
// (из персонального слота active_tasks/{uid}) со status.json в S3. Это
// компенсирует то, что воркеры не пишут в Firestore: после завершения задачи
// слот освобождается при следующей проверке лимита/статистики.
//
// Реконсиляция работает с отдельным коротким контекстом: отмена опроса из
// браузера не должна обрывать сверку на середине и плодить ложные warning.
func (h *handler) reconcileUserActiveTasks(ctx context.Context, userID string) ([]taskRecord, error) {
	reconcileCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 8*time.Second)
	defer cancel()

	slot, err := h.getActiveTaskSlot(reconcileCtx, userID)
	if err != nil {
		return nil, err
	}
	if slot == nil {
		return nil, nil
	}

	rec := *slot
	resolved, terminal, err := h.resolveTaskStatus(reconcileCtx, rec)
	if err != nil {
		// Ошибка S3 не должна открывать второй слот: считаем задачу активной.
		if reconcileCtx.Err() == nil {
			h.logger.Warnf("Failed to reconcile task %s for user %s: %v", rec.ID, userID, err)
		}
		return []taskRecord{rec}, nil
	}
	if terminal || resolved != rec.Status {
		if err := h.UpdateTaskStatus(reconcileCtx, rec.ID, resolved); err != nil {
			if reconcileCtx.Err() == nil {
				h.logger.Warnf("Failed to update task %s status to %s: %v", rec.ID, resolved, err)
			}
			if terminal {
				// Слот не удалось освободить — не рискуем запускать вторую задачу.
				return []taskRecord{rec}, nil
			}
			rec.Task.Status = resolved
			return []taskRecord{rec}, nil
		}
		if terminal {
			return nil, nil
		}
		rec.Task.Status = resolved
	}
	return []taskRecord{rec}, nil
}

// clearOrphanActiveLock удаляет active_tasks/{uid}, если связанная задача уже
// не существует или находится в терминальном статусе.
func (h *handler) clearOrphanActiveLock(ctx context.Context, userID string) error {
	client, err := h.firebaseApp.Firestore(ctx)
	if err != nil {
		return err
	}
	defer client.Close()

	activeRef := client.Collection("active_tasks").Doc(userID)
	return client.RunTransaction(ctx, func(ctx context.Context, tx *firestore.Transaction) error {
		activeSnap, err := tx.Get(activeRef)
		if err != nil {
			if grpcstatus.Code(err) == codes.NotFound {
				return nil
			}
			return err
		}
		var active struct {
			TaskID string `firestore:"task_id"`
		}
		if err := activeSnap.DataTo(&active); err != nil || active.TaskID == "" {
			return tx.Delete(activeRef)
		}
		taskSnap, err := tx.Get(client.Collection("tasks").Doc(active.TaskID))
		if err != nil {
			if grpcstatus.Code(err) == codes.NotFound {
				return tx.Delete(activeRef)
			}
			return err
		}
		var task Task
		if err := taskSnap.DataTo(&task); err != nil || isTerminalTaskStatus(task.Status) {
			return tx.Delete(activeRef)
		}
		return nil
	})
}

func (h *handler) resolveTaskStatus(ctx context.Context, rec taskRecord) (TaskStatus, bool, error) {
	progress, found, err := h.readSolutionStatus(ctx, rec.UserID, rec.SolutionID)
	if err == nil {
		if found && (progress.TaskID == "" || progress.TaskID == rec.ID) {
			if mapped, terminal, ok := taskStatusFromProgress(progress); ok {
				return mapped, terminal, nil
			}
		}
	} else if ctx.Err() != nil {
		// Контекст реконсиляции истёк — статус неизвестен, ничего не меняем.
		return rec.Status, false, err
	}

	// status.json отсутствует, относится к другой задаче или S3 не ответил.
	// Если задача висит без подтверждения дольше taskOrphanTimeout — считаем
	// её осиротевшей, иначе слот может остаться занятым навсегда.
	order := taskOrderMicros(rec.Task)
	if order > 0 && time.Now().UnixMicro()-order > taskOrphanTimeout.Microseconds() {
		return TaskStatusFailed, true, nil
	}
	if err != nil {
		return rec.Status, false, err
	}
	return rec.Status, false, nil
}

func taskStatusFromProgress(progress taskProgress) (status TaskStatus, terminal, ok bool) {
	switch strings.ToLower(strings.TrimSpace(progress.Status)) {
	case "queued", "pending":
		return TaskStatusPending, false, true
	case "running", "processing":
		return TaskStatusProcessing, false, true
	case "completed", "success", "finished":
		return TaskStatusCompleted, true, true
	case "failed", "error", "cancelled", "canceled":
		if progress.WillRetry {
			return TaskStatusPending, false, true
		}
		return TaskStatusFailed, true, true
	default:
		return "", false, false
	}
}

func parseTaskProgress(body []byte) (taskProgress, bool) {
	var progress taskProgress
	if err := json.Unmarshal(body, &progress); err != nil {
		return taskProgress{}, false
	}
	return progress, true
}

func isS3NotFound(err error) bool {
	var noSuchKey *types.NoSuchKey
	var notFound *types.NotFound
	if errors.As(err, &noSuchKey) || errors.As(err, &notFound) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "nosuchkey") ||
		strings.Contains(msg, "notfound") ||
		strings.Contains(msg, "status code: 404")
}

func (h *handler) readSolutionStatus(ctx context.Context, userID, solutionID string) (taskProgress, bool, error) {
	if h.s3Client == nil {
		return taskProgress{}, false, errors.New("S3 client is not initialized")
	}
	readCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	key := fmt.Sprintf("users/%s/solutions/%s/status.json", userID, solutionID)
	result, err := h.s3Client.GetObject(readCtx, &s3.GetObjectInput{
		Bucket: aws.String(os.Getenv("AWS_S3_BUCKET_NAME")),
		Key:    aws.String(key),
	})
	if err != nil {
		if isS3NotFound(err) {
			return taskProgress{}, false, nil
		}
		return taskProgress{}, false, fmt.Errorf("failed to read %s: %w", key, err)
	}
	defer result.Body.Close()

	body, err := io.ReadAll(io.LimitReader(result.Body, maxStatusJSONSize+1))
	if err != nil {
		return taskProgress{}, false, fmt.Errorf("failed to read %s body: %w", key, err)
	}
	if len(body) > maxStatusJSONSize {
		return taskProgress{}, false, fmt.Errorf("%s is too large", key)
	}
	progress, ok := parseTaskProgress(body)
	if !ok {
		return taskProgress{}, false, fmt.Errorf("failed to parse %s", key)
	}
	return progress, true, nil
}

// syncTaskFromSolutionStatus обновляет задачу по данным status.json. Вызывается
// из GetSolutionStatus, чтобы обычный polling статуса освобождал слот.
func (h *handler) syncTaskFromSolutionStatus(ctx context.Context, userID, solutionID string, body []byte) {
	progress, ok := parseTaskProgress(body)
	if !ok || progress.TaskID == "" || h.firebaseApp == nil {
		return
	}
	status, _, ok := taskStatusFromProgress(progress)
	if !ok {
		return
	}
	syncCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := h.updateTaskStatus(syncCtx, progress.TaskID, status, userID, solutionID); err != nil {
		h.logger.Warnf("Failed to sync task %s from status.json: %v", progress.TaskID, err)
	}
}
