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

// UserTaskInfo — персональная часть ответа /api/system/stats.
type UserTaskInfo struct {
	TaskID      string `json:"task_id"`
	SolutionID  string `json:"solution_id"`
	Queue       string `json:"queue"`
	Status      string `json:"status"`
	Position    int    `json:"position,omitempty"`
	QueueLength int    `json:"queue_length,omitempty"`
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

func taskComesBefore(a, b taskRecord) bool {
	ao, bo := taskOrderMicros(a.Task), taskOrderMicros(b.Task)
	if ao != bo {
		return ao < bo
	}
	return a.ID < b.ID
}

// GetActiveTasksCount возвращает количество активных задач пользователя
func (h *handler) GetActiveTasksCount(ctx context.Context, userID string) (int, error) {
	tasks, err := h.listUserActiveTasks(ctx, userID)
	if err != nil {
		return 0, err
	}
	return len(tasks), nil
}

func (h *handler) listUserActiveTasks(ctx context.Context, userID string) ([]taskRecord, error) {
	client, err := h.firebaseApp.Firestore(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get Firestore client: %w", err)
	}
	defer client.Close()

	// Считаем задачи со статусом pending или processing
	query := client.Collection("tasks").
		Where("user_id", "==", userID).
		Where("status", "in", []TaskStatus{TaskStatusPending, TaskStatusProcessing})

	iter := query.Documents(ctx)
	defer iter.Stop()

	var tasks []taskRecord
	for {
		doc, err := iter.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("failed to iterate tasks: %w", err)
		}
		var task Task
		if err := doc.DataTo(&task); err != nil {
			return nil, fmt.Errorf("failed to decode task %s: %w", doc.Ref.ID, err)
		}
		tasks = append(tasks, taskRecord{ID: doc.Ref.ID, Task: task})
	}

	return tasks, nil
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
		if err == nil && snap.Exists() {
			return errTaskInProgress
		}

		if err := tx.Create(newTaskRef, taskData); err != nil {
			return fmt.Errorf("failed to create task: %w", err)
		}
		if err := tx.Create(activeRef, map[string]interface{}{
			"task_id":     newTaskRef.ID,
			"user_id":     userID,
			"solution_id": solutionID,
			"queue":       queue,
			"created_at":  timestamp,
		}); err != nil {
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

// reconcileUserActiveTasks сверяет незавершённые задачи пользователя с
// status.json в S3. Это компенсирует то, что воркеры не пишут в Firestore:
// после завершения задачи персональный слот освобождается при следующей
// проверке лимита/статистики.
func (h *handler) reconcileUserActiveTasks(ctx context.Context, userID string) ([]taskRecord, error) {
	tasks, err := h.listUserActiveTasks(ctx, userID)
	if err != nil {
		return nil, err
	}
	if len(tasks) == 0 {
		if err := h.clearOrphanActiveLock(ctx, userID); err != nil {
			h.logger.Warnf("Failed to clear orphan active task slot for user %s: %v", userID, err)
		}
		return nil, nil
	}

	active := make([]taskRecord, 0, len(tasks))
	for _, rec := range tasks {
		resolved, terminal, err := h.resolveTaskStatus(ctx, rec)
		if err != nil {
			// Ошибка S3 не должна открывать второй слот: считаем задачу активной.
			h.logger.Warnf("Failed to reconcile task %s for user %s: %v", rec.ID, userID, err)
			active = append(active, rec)
			continue
		}
		if terminal || resolved != rec.Status {
			if err := h.UpdateTaskStatus(ctx, rec.ID, resolved); err != nil {
				h.logger.Warnf("Failed to update task %s status to %s: %v", rec.ID, resolved, err)
				if terminal {
					// Слот не удалось освободить — не рискуем запускать вторую задачу.
					active = append(active, rec)
				} else {
					rec.Task.Status = resolved
					active = append(active, rec)
				}
				continue
			}
			if terminal {
				continue
			}
			rec.Task.Status = resolved
		}
		active = append(active, rec)
	}
	return active, nil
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
	if err != nil {
		return rec.Status, false, err
	}
	if found && (progress.TaskID == "" || progress.TaskID == rec.ID) {
		if mapped, terminal, ok := taskStatusFromProgress(progress); ok {
			return mapped, terminal, nil
		}
	}

	order := taskOrderMicros(rec.Task)
	if order > 0 && time.Now().UnixMicro()-order > taskOrphanTimeout.Microseconds() {
		return TaskStatusFailed, true, nil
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
	if err := h.updateTaskStatus(ctx, progress.TaskID, status, userID, solutionID); err != nil {
		h.logger.Warnf("Failed to sync task %s from status.json: %v", progress.TaskID, err)
	}
}

func queuePosition(taskID, queue string, queued []taskRecord) int {
	var current *taskRecord
	for i := range queued {
		if queued[i].ID == taskID && taskQueueName(queued[i].Task) == queue {
			current = &queued[i]
			break
		}
	}
	if current == nil {
		return 1
	}
	position := 1
	for i := range queued {
		candidate := queued[i]
		if candidate.ID == current.ID || taskQueueName(candidate.Task) != queue {
			continue
		}
		if taskComesBefore(candidate, *current) {
			position++
		}
	}
	return position
}

func (h *handler) listQueuedTasks(ctx context.Context, queue string) ([]taskRecord, error) {
	client, err := h.firebaseApp.Firestore(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get Firestore client: %w", err)
	}
	defer client.Close()

	iter := client.Collection("tasks").
		Where("status", "==", TaskStatusPending).
		Documents(ctx)
	defer iter.Stop()

	var queued []taskRecord
	for {
		doc, err := iter.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("failed to iterate queued tasks: %w", err)
		}
		var task Task
		if err := doc.DataTo(&task); err != nil {
			continue
		}
		if taskQueueName(task) != queue {
			continue
		}
		queued = append(queued, taskRecord{ID: doc.Ref.ID, Task: task})
	}
	return queued, nil
}

// GetUserTaskInfo возвращает состояние активной задачи пользователя и его
// место среди ожидающих задач соответствующей очереди.
func (h *handler) GetUserTaskInfo(ctx context.Context, userID string, queueLengths map[string]int) (*UserTaskInfo, error) {
	active, err := h.reconcileUserActiveTasks(ctx, userID)
	if err != nil {
		return nil, err
	}
	if len(active) == 0 {
		return nil, nil
	}

	// При наличии старых записей без слота выбираем самую раннюю задачу.
	current := active[0]
	for _, rec := range active[1:] {
		if taskComesBefore(rec, current) {
			current = rec
		}
	}

	queue := taskQueueName(current.Task)
	info := &UserTaskInfo{
		TaskID:      current.ID,
		SolutionID:  current.SolutionID,
		Queue:       queue,
		Status:      string(current.Status),
		QueueLength: queueLengths[queue],
	}

	switch current.Status {
	case TaskStatusProcessing:
		info.Status = "processing"
	case TaskStatusPending:
		queued, err := h.listQueuedTasks(ctx, queue)
		if err != nil {
			return nil, err
		}
		info.Status = "queued"
		info.Position = queuePosition(current.ID, queue, queued)
		if info.QueueLength > 0 && info.Position > info.QueueLength {
			info.Position = info.QueueLength
		}
	}
	return info, nil
}
