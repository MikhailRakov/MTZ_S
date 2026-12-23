// internal/user/handler.go
package user

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"3dmtzinversionservice/internal/handlers" // Убедитесь, что путь правильный
	"3dmtzinversionservice/internal/rabbitmq"
	"3dmtzinversionservice/pkg/logging" // Убедитесь, что путь правильный

	firebase "firebase.google.com/go/v4"
	"firebase.google.com/go/v4/auth"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/julienschmidt/httprouter"
	amqp "github.com/rabbitmq/amqp091-go"
	///aws
)

// Убедитесь, что handler реализует интерфейс handlers.Handler
var _ handlers.Handler = &handler{}

// Константы для URL
const (
	getOrCreateUserURL = "/api/users/self"
)

// User представляет структуру документа пользователя в Firestore.
type User struct {
	UID         string  `firestore:"uid"`
	Email       *string `firestore:"email,omitempty"`
	DisplayName *string `firestore:"displayName,omitempty"`
	PhotoURL    *string `firestore:"photoURL,omitempty"`
	// Используем json:"-" для полей, которые устанавливаются сервером
	CreatedAt    time.Time `firestore:"createdAt" json:"-"`
	LastLoginAt  time.Time `firestore:"lastLoginAt" json:"-"`
	Subscription struct {
		LastResetDate time.Time `firestore:"lastResetDate"`
	} `firestore:"subscription"`
	// Inversions будет подколлекцией
}

// handler реализует логику обработки запросов для пользователей.
type handler struct {
	logger      *logging.Logger
	firebaseApp *firebase.App // Добавляем зависимость от Firebase App
	authClient  *auth.Client  // Добавляем зависимость от Auth Client
	rabbit      *rabbitmq.Manager
	s3Client    *s3.Client

	queueStatsMu sync.Mutex
	queueStats   *queueStatsSnapshot

	uploadSem     chan struct{}
	uploadSemOnce sync.Once
}

// acquireUploadSlot ограничивает число одновременных загрузок (крупные файлы
// до 1 ГБ). При превышении лимита возвращает false — обработчик отвечает 429.
func (h *handler) acquireUploadSlot() (release func(), ok bool) {
	h.uploadSemOnce.Do(func() {
		if h.uploadSem == nil {
			h.uploadSem = make(chan struct{}, maxConcurrentUploads)
		}
	})
	select {
	case h.uploadSem <- struct{}{}:
		return func() { <-h.uploadSem }, true
	default:
		return nil, false
	}
}

// queueStatsTTL — сколько живёт снимок статистики очереди. Дашборд
// опрашивает /api/system/stats раз в 10 секунд из каждой открытой вкладки;
// короткий кэш склеивает одновременные запросы в один QueueDeclarePassive
// и не даёт пачке вкладок конкурировать за переподключение к брокеру.
const queueStatsTTL = 2 * time.Second

type queueStatsSnapshot struct {
	queues map[string]amqp.Queue
	err    error
	at     time.Time
}

// NewHandler создает новый экземпляр handler.
// Мы передаем зависимости через конструктор.
func NewHandler(logger *logging.Logger, firebaseApp *firebase.App, authClient *auth.Client, rabbit *rabbitmq.Manager, s3Client *s3.Client) handlers.Handler {
	return &handler{
		logger:      logger,
		firebaseApp: firebaseApp, // Сохраняем зависимости
		authClient:  authClient,  //
		rabbit:      rabbit,
		s3Client:    s3Client,
	}
}

// func (h *handler) SendToQueue(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
// 	// 1. Получаем ID токена из заголовка Authorization
// 	authHeader := r.Header.Get("Authorization")
// 	if authHeader == "" {
// 		http.Error(w, "Authorization header is required", http.StatusUnauthorized)
// 		return
// 	}

// 	const bearerPrefix = "Bearer "
// 	if !strings.HasPrefix(authHeader, bearerPrefix) {
// 		http.Error(w, "Invalid Authorization header format", http.StatusUnauthorized)
// 		return
// 	}

// 	idTokenStr := authHeader[len(bearerPrefix):]
// 	if idTokenStr == "" {
// 		http.Error(w, "ID Token is required", http.StatusUnauthorized)
// 		return
// 	}

// 	// 2. Проверяем токен с помощью Firebase Admin SDK Auth
// 	token, err := h.authClient.VerifyIDToken(r.Context(), idTokenStr)
// 	if err != nil {
// 		h.logger.Errorf("Failed to verify ID token: %v", err)
// 		http.Error(w, "Invalid ID token", http.StatusUnauthorized)
// 		return
// 	}

// 	uid := token.UID
// 	solutionID := ps.ByName("solutionID")
// 	h.logger.Infof("Verified user token for UID (SendToQueue): %s, SolutionID: %s", uid, solutionID)

// 	if solutionID == "" {
// 		http.Error(w, "Solution ID is required", http.StatusBadRequest)
// 		return
// 	}

// 	// 3. (Опционально) Проверяем, существует ли решение у пользователя
// 	// Это зависит от вашей логики. Можно пропустить, если очередь сама проверит.

// 	// 4. Читаем тело запроса (может содержать дополнительные параметры)
// 	var reqBody map[string]interface{}
// 	if r.ContentLength > 0 {
// 		body, err := io.ReadAll(r.Body)
// 		if err != nil {
// 			h.logger.Errorf("Failed to read request body: %v", err)
// 			http.Error(w, "Bad request", http.StatusBadRequest)
// 			return
// 		}
// 		defer r.Body.Close()

// 		if err := json.Unmarshal(body, &reqBody); err != nil {
// 			h.logger.Errorf("Failed to decode request JSON: %v", err)
// 			http.Error(w, "Bad request: invalid JSON", http.StatusBadRequest)
// 			return
// 		}
// 	}

// 	// 5. Подготавливаем сообщение для отправки в RabbitMQ
// 	message := map[string]interface{}{
// 		"user_id":     uid,
// 		"solution_id": solutionID,
// 		"timestamp":   time.Now().Unix(), // Добавляем временную метку
// 		// Можно добавить другие поля из reqBody, если нужно
// 		"parameters": reqBody, // Передаем тело запроса как параметры
// 	}

// 	messageBody, err := json.Marshal(message)
// 	if err != nil {
// 		h.logger.Errorf("Failed to marshal message to JSON: %v", err)
// 		http.Error(w, "Internal server error", http.StatusInternalServerError)
// 		return
// 	}

// 	// 6. Отправляем сообщение в очередь RabbitMQ
// 	if h.rabbitCh == nil {
// 		h.logger.Error("RabbitMQ channel is not initialized")
// 		http.Error(w, "Internal server error: Messaging system unavailable", http.StatusInternalServerError)
// 		return
// 	}

// 	err = h.rabbitCh.PublishWithContext(
// 		r.Context(),
// 		"",                  // exchange (по умолчанию)
// 		"calculation_tasks", // routing key (имя очереди)
// 		false,               // mandatory
// 		false,               // immediate
// 		amqp.Publishing{
// 			ContentType: "application/json",
// 			Body:        messageBody,
// 		})
// 	if err != nil {
// 		h.logger.Errorf("Failed to publish message to RabbitMQ: %v", err)
// 		http.Error(w, "Failed to send task to queue", http.StatusInternalServerError)
// 		return
// 	}

// 	h.logger.Infof("Message sent to queue for user %s, solution %s", uid, solutionID)

// 	// 7. Возвращаем успешный ответ
// 	w.Header().Set("Content-Type", "application/json")
// 	w.WriteHeader(http.StatusOK) // 200 OK
// 	response := map[string]interface{}{
// 		"status":      "success",
// 		"message":     "Task sent to queue",
// 		"user_id":     uid,
// 		"solution_id": solutionID,
// 	}
// 	json.NewEncoder(w).Encode(response)
// }

func (h *handler) UploadSolutionFile1(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {

	// 1. Получаем ID токена из заголовка Authorization
	authHeader := r.Header.Get("Authorization")
	if authHeader == "" {
		http.Error(w, "Authorization header is required", http.StatusUnauthorized)
		return
	}

	const bearerPrefix = "Bearer "
	if !strings.HasPrefix(authHeader, bearerPrefix) {
		http.Error(w, "Invalid Authorization header format", http.StatusUnauthorized)
		return
	}

	idTokenStr := authHeader[len(bearerPrefix):]
	if idTokenStr == "" {
		http.Error(w, "ID Token is required", http.StatusUnauthorized)
		return
	}

	// 2. Проверяем токен с помощью Firebase Admin SDK Auth
	token, err := h.authClient.VerifyIDToken(r.Context(), idTokenStr)
	if err != nil {
		h.logger.Errorf("Failed to verify ID token: %v", err)
		http.Error(w, "Invalid ID token", http.StatusUnauthorized)
		return
	}

	uid := token.UID
	solutionID := ps.ByName("solutionID")
	h.logger.Infof("Verified user token for UID (UploadFile): %s, SolutionID: %s", uid, solutionID)

	if solutionID == "" || !isValidSolutionID(solutionID) {
		http.Error(w, "Solution ID is required", http.StatusBadRequest)
		return
	}

	release, ok := h.acquireUploadSlot()
	if !ok {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"server is busy","message":"too many concurrent uploads, please try again later"}`))
		return
	}
	defer release()

	// 3. Ограничиваем размер тела запроса (например, 32 МБ)
	const maxUploadSize int64 = 32 << 20 // 32 MB
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadSize)
	if err := r.ParseMultipartForm(maxUploadSize); err != nil {
		h.logger.Errorf("Failed to parse multipart form (too large?): %v", err)
		http.Error(w, "File too large or invalid form", http.StatusBadRequest)
		return
	}
	if r.MultipartForm != nil {
		// Удаляем временные файлы больших multipart-частей после обработки
		defer r.MultipartForm.RemoveAll()
	}

	// 4. Получаем файл из формы
	file, fileHeader, err := r.FormFile("file") // Ключ "file" из FormData
	if err != nil {
		h.logger.Errorf("Failed to get file from form: %v", err)
		http.Error(w, "Failed to get file from request", http.StatusBadRequest)
		return
	}
	defer file.Close()

	// 5. Проверяем имя файла и расширение (имя очищается от путей и опасных
	// символов, т.к. попадает в S3-ключ, UI и логи)
	filename := sanitizeUploadFilename(fileHeader.Filename)
	if filename == "" {
		http.Error(w, "Filename is missing", http.StatusBadRequest)
		return
	}
	ext := strings.ToLower(filepath.Ext(filename))
	if ext != ".zip" {
		http.Error(w, "Only .zip files are allowed", http.StatusBadRequest)
		return
	}
	filename = uid + solutionID
	h.logger.Infof("File %s uploaded successfully for user %s, solution %s ", filename, uid, solutionID)

	// 10. Возвращаем успешный ответ
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated) // 201 Created
	response := map[string]interface{}{
		"message":  "File uploaded successfully",
		"filename": filename, // Или относительный путь, если нужно
	}
	if err := json.NewEncoder(w).Encode(response); err != nil {
		h.logger.Errorf("Failed to encode response JSON: %v", err)
		// Заголовки уже отправлены, ничего не поделаешь
	}
}

func writeActiveTaskConflict(w http.ResponseWriter, active taskRecord) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusTooManyRequests)
	_ = json.NewEncoder(w).Encode(map[string]interface{}{
		"error":   "task_in_progress",
		"message": "У вас уже есть активная задача. Дождитесь её завершения.",
		"active_task": map[string]interface{}{
			"task_id":     active.ID,
			"solution_id": active.SolutionID,
			"queue":       taskQueueName(active.Task),
			"status":      string(active.Status),
		},
	})
}

// rejectIfUserHasActiveTask проверяет лимит до чтения/загрузки большого файла.
// Окончательная защита от гонки — транзакция в CreateTask.
func (h *handler) rejectIfUserHasActiveTask(w http.ResponseWriter, r *http.Request, uid string) bool {
	active, err := h.reconcileUserActiveTasks(r.Context(), uid)
	if err != nil {
		h.logger.Errorf("Failed to check active tasks for user %s: %v", uid, err)
		http.Error(w, "Internal server error: failed to check active task", http.StatusInternalServerError)
		return true
	}
	if len(active) >= maxActiveTasksPerUser {
		h.logger.Warnf("User %s already has an active task %s", uid, active[0].ID)
		writeActiveTaskConflict(w, active[0])
		return true
	}
	return false
}

func (h *handler) writeCreateTaskError(w http.ResponseWriter, uid string, err error) {
	if errors.Is(err, errTaskInProgress) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"task_in_progress","message":"У вас уже есть активная задача. Дождитесь её завершения."}`))
		return
	}
	h.logger.Errorf("Failed to create task record for user %s: %v", uid, err)
	http.Error(w, "Internal server error: failed to create task", http.StatusInternalServerError)
}

func (h *handler) failTaskAfterSubmissionError(ctx context.Context, taskID string) {
	if taskID == "" {
		return
	}
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := h.UpdateTaskStatus(cleanupCtx, taskID, TaskStatusFailed); err != nil {
		h.logger.Errorf("Failed to release task %s after submission error: %v", taskID, err)
	}
}

func (h *handler) UploadSolutionFile(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
	// 1. Аутентификация через общий helper (контекст middleware или Bearer)
	uid, err := h.authenticateRequest(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	solutionID := ps.ByName("solutionID")
	if solutionID == "" || !isValidSolutionID(solutionID) {
		http.Error(w, "Solution ID is required", http.StatusBadRequest)
		return
	}
	h.logger.Infof("Verified user token for UID (UploadFile): %s, SolutionID: %s", uid, solutionID)

	// Один активный расчёт/конвертация на пользователя. Проверяем до приёма
	// файла, чтобы не тратить трафик и место во временной ФС.
	if h.rejectIfUserHasActiveTask(w, r, uid) {
		return
	}

	// Ограничиваем число одновременных загрузок (общий с raw-upload слот).
	release, ok := h.acquireUploadSlot()
	if !ok {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"server is busy","message":"too many concurrent uploads, please try again later"}`))
		return
	}
	defer release()

	// 4. Ограничиваем размер тела запроса (например, 32 МБ)
	const maxUploadSize int64 = 32 << 20 // 32 MB
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadSize)
	if err := r.ParseMultipartForm(maxUploadSize); err != nil {
		h.logger.Errorf("Failed to parse multipart form (too large?): %v", err)
		http.Error(w, "File too large or invalid form", http.StatusBadRequest)
		return
	}
	if r.MultipartForm != nil {
		// Удаляем временные файлы больших multipart-частей после обработки
		defer r.MultipartForm.RemoveAll()
	}

	// 4. Получаем файл из формы
	file, fileHeader, err := r.FormFile("file") // Ключ "file" из FormData
	if err != nil {
		h.logger.Errorf("Failed to get file from form: %v", err)
		http.Error(w, "Failed to get file from request", http.StatusBadRequest)
		return
	}
	defer file.Close() // ВАЖНО: Закрываем файл после использования

	// 5. Проверяем имя файла и расширение. Имя санитайзим: оно попадает в
	// S3-ключ и в сообщение очереди (consumer валидирует его формат).
	filename := sanitizeUploadFilename(fileHeader.Filename)
	if filename == "" {
		http.Error(w, "Filename is missing", http.StatusBadRequest)
		return
	}
	ext := strings.ToLower(filepath.Ext(filename))
	if ext != ".zip" {
		http.Error(w, "Only .zip files are allowed", http.StatusBadRequest)
		return
	}
	if h.s3Client == nil {
		h.logger.Error("S3 client is not initialized in UploadSolutionFile")
		http.Error(w, "Internal server error: S3 client not available", http.StatusInternalServerError)
		return
	}

	if h.rabbit == nil {
		h.logger.Error("RabbitMQ manager is not initialized in UploadSolutionFile")
		http.Error(w, "Internal server error: RabbitMQ channel not available", http.StatusInternalServerError)
		return
	}

	s3Key := fmt.Sprintf("users/%s/solutions/%s/%s", uid, solutionID, filename)

	// Читаем содержимое файла в память (для PutObject)
	// ВНИМАНИЕ: Для больших файлов лучше использовать UploadManager или stream
	fileBytes, err := io.ReadAll(file) // file уже открыт из FormFile
	if err != nil {
		h.logger.Errorf("Failed to read file contents: %v", err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}
	// Проверяем содержимое архива до загрузки в S3: только Profiles.dat и
	// Coarse.dat, без zip-bomb и недопустимых записей.
	if err := validateSolutionZip(fileBytes); err != nil {
		h.logger.Infof("Rejected solution archive for user %s, solution %s: %v", uid, solutionID, err)
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	h.logger.Infof("S3 Bucket: %s", os.Getenv("AWS_S3_BUCKET_NAME"))
	// Подготовим параметры для PutObject
	putObjectInput := &s3.PutObjectInput{
		Bucket: aws.String(os.Getenv("AWS_S3_BUCKET_NAME")), // Используем переменную из .env
		Key:    aws.String(s3Key),
		Body:   bytes.NewReader(fileBytes), // Передаем содержимое файла
		// ACL:  types.ObjectCannedACL("private"), // Установите ACL по необходимости
	}

	// Выполним PutObject
	_, err = h.s3Client.PutObject(r.Context(), putObjectInput)
	if err != nil {
		h.logger.Errorf("Failed to upload file to S3: %v", err)
		http.Error(w, "Failed to upload file to S3", http.StatusInternalServerError)
		return
	}

	h.logger.Infof("File %s uploaded to S3 successfully for user %s, solution %s (key: %s)", filename, uid, solutionID, s3Key)

	// 5. Создаём запись задачи в Firestore ПЕРЕД отправкой в очередь
	timestamp := time.Now().Unix()
	taskID, err := h.CreateTaskWithQueue(r.Context(), uid, solutionID, s3Key, rabbitmq.QueueCalculation, timestamp)
	if err != nil {
		h.writeCreateTaskError(w, uid, err)
		return
	}
	h.logger.Infof("Created task record with ID %s for user %s, solution %s", taskID, uid, solutionID)

	// Статус «в очереди» записываем ДО публикации в очередь: интерфейс сразу
	// показывает актуальное состояние вместо завершённого прошлого запуска.
	// Потребитель перезапишет status.json, когда подберёт задачу.
	if serr := h.writeQueuedStatus(r.Context(), uid, solutionID, taskID); serr != nil {
		h.logger.Errorf("Failed to write queued status for %s: %v", solutionID, serr)
		h.failTaskAfterSubmissionError(r.Context(), taskID)
		http.Error(w, "Failed to write queued status", http.StatusInternalServerError)
		return
	}

	// 6. Отправка ключа в очередь RabbitMQ
	// Подготавливаем сообщение
	message := map[string]interface{}{
		"user_id":     uid,
		"solution_id": solutionID,
		"s3_file_key": s3Key,
		"task_id":     taskID, // Добавляем ID задачи для отслеживания
		"timestamp":   timestamp,
	}

	messageBody, err := json.Marshal(message)
	if err != nil {
		h.logger.Errorf("Failed to marshal message to JSON: %v", err)
		h.failTaskAfterSubmissionError(r.Context(), taskID)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	// Отправляем сообщение в очередь (Manager сам переподключится,
	// если соединение с брокером умерло)
	if h.rabbit == nil {
		h.logger.Error("RabbitMQ manager is not initialized")
		h.failTaskAfterSubmissionError(r.Context(), taskID)
		http.Error(w, "Internal server error: Messaging system unavailable", http.StatusInternalServerError)
		return
	}

	err = h.publishTask(r.Context(), messageBody)
	if err != nil {
		h.logger.Errorf("Failed to publish message to RabbitMQ: %v", err)
		h.failTaskAfterSubmissionError(r.Context(), taskID)
		if werr := h.writeFailedStatus(r.Context(), uid, solutionID, taskID, "queue publish failed"); werr != nil {
			h.logger.Errorf("Failed to write failed status for %s: %v", solutionID, werr)
		}
		http.Error(w, "Failed to send task to queue", http.StatusInternalServerError)
		return
	}

	h.logger.Infof("S3 file key message sent to queue for user %s, solution %s, key: %s, task_id: %s", uid, solutionID, s3Key, taskID)
	// --- КОНЕЦ НОВОГО ---

	// 10. Возвращаем успешный ответ клиенту
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated) // 201 Created
	response := map[string]interface{}{
		"message":  "File uploaded to S3 and task sent to queue successfully", // Изменено сообщение
		"filename": filename,
		"s3_key":   s3Key, // Полезно вернуть ключ, если клиенту он нужен
		"task_id":  taskID,
		"queue":    rabbitmq.QueueCalculation,
		// "size":     written, // Убрано, так как файл не сохраняется на диск
		// "path":     fullPath, // Убрано
	}
	if err := json.NewEncoder(w).Encode(response); err != nil {
		h.logger.Errorf("Failed to encode response JSON: %v", err)
		// Заголовки уже отправлены
	}
}

// GetDownloadURL генерирует presigned URL для скачивания файла из S3
func (h *handler) GetDownloadURL(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
	// 1. Аутентификация
	uid, err := h.authenticateRequest(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}

	// 2. Получаем ключ файла из query-параметра
	s3Key := r.URL.Query().Get("key")
	if s3Key == "" {
		http.Error(w, `{"error":"key parameter is required"}`, http.StatusBadRequest)
		return
	}

	// 3. Проверяем, что файл принадлежит пользователю
	expectedPrefix := fmt.Sprintf("users/%s/", uid)
	if !strings.HasPrefix(s3Key, expectedPrefix) {
		h.logger.Warnf("User %s attempted to access unauthorized key: %s", uid, s3Key)
		http.Error(w, `{"error":"access denied"}`, http.StatusForbidden)
		return
	}

	// 4. Генерируем presigned URL (действует 15 минут)
	presignClient := s3.NewPresignClient(h.s3Client)
	presignedReq, err := presignClient.PresignGetObject(r.Context(), &s3.GetObjectInput{
		Bucket: aws.String(os.Getenv("AWS_S3_BUCKET_NAME")),
		Key:    aws.String(s3Key),
	}, func(o *s3.PresignOptions) {
		o.Expires = 15 * time.Minute
	})
	if err != nil {
		h.logger.Errorf("Failed to generate presigned URL for %s: %v", s3Key, err)
		http.Error(w, `{"error":"failed to generate download link"}`, http.StatusInternalServerError)
		return
	}

	// 5. Возвращаем ссылку
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{
		"download_url": presignedReq.URL,
		"expires_in":   "900",
	})
}

func (h *handler) GetSolutionFiles(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
	solutionID := ps.ByName("solutionID")
	if solutionID == "" || !isValidSolutionID(solutionID) {
		http.Error(w, `{"error":"solution_id is required"}`, http.StatusBadRequest)
		return
	}

	// 1. Аутентификация
	uid, err := h.authenticateRequest(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	// 3. Формируем префикс для поиска результатов
	prefix := fmt.Sprintf("users/%s/solutions/%s/results/", uid, solutionID)
	bucketName := os.Getenv("AWS_S3_BUCKET_NAME")

	// 4. Запрашиваем список объектов из S3
	listInput := &s3.ListObjectsV2Input{
		Bucket: aws.String(bucketName),
		Prefix: aws.String(prefix),
	}

	result, err := h.s3Client.ListObjectsV2(r.Context(), listInput)
	if err != nil {
		h.logger.Errorf("Failed to list S3 objects for %s: %v", prefix, err)
		http.Error(w, `{"error":"failed to list files"}`, http.StatusInternalServerError)
		return
	}

	// 5. Преобразуем в удобный JSON
	type FileInfo struct {
		Name         string    `json:"name"`
		Key          string    `json:"key"`
		Size         int64     `json:"size"`
		LastModified time.Time `json:"last_modified"`
	}

	var files []FileInfo
	for _, obj := range result.Contents {
		fileName := filepath.Base(*obj.Key)
		files = append(files, FileInfo{
			Name:         fileName,
			Key:          *obj.Key,
			Size:         *obj.Size,
			LastModified: *obj.LastModified,
		})
	}

	// 6. Отправляем ответ
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"solution_id": solutionID,
		"files":       files,
	})
}

// GetSolutionFile returns a specific file from solution results
func (h *handler) GetSolutionFile(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
	solutionID := ps.ByName("solutionID")
	fileKey := ps.ByName("fileKey")

	if solutionID == "" || !isValidSolutionID(solutionID) || fileKey == "" {
		http.Error(w, `{"error":"solution_id and file_key are required"}`, http.StatusBadRequest)
		return
	}

	// httprouter возвращает параметр *fileKey с ведущим слэшем — убираем его,
	// иначе проверка принадлежности файла пользователю ниже всегда падает
	fileKey = strings.TrimPrefix(fileKey, "/")

	// Decode URL-encoded fileKey
	decodedKey, err := url.PathUnescape(fileKey)
	if err != nil {
		h.logger.Errorf("Failed to decode file key: %v", err)
		http.Error(w, `{"error":"invalid file key"}`, http.StatusBadRequest)
		return
	}

	// Аутентификация
	uid, err := h.authenticateRequest(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}

	// Verify that the file belongs to this user and solution
	expectedPrefix := fmt.Sprintf("users/%s/solutions/%s/", uid, solutionID)
	if !strings.HasPrefix(decodedKey, expectedPrefix) {
		h.logger.Warnf("User %s attempted to access unauthorized file: %s", uid, decodedKey)
		http.Error(w, `{"error":"access denied"}`, http.StatusForbidden)
		return
	}

	// Get file from S3
	bucketName := os.Getenv("AWS_S3_BUCKET_NAME")
	getInput := &s3.GetObjectInput{
		Bucket: aws.String(bucketName),
		Key:    aws.String(decodedKey),
	}

	result, err := h.s3Client.GetObject(r.Context(), getInput)
	if err != nil {
		h.logger.Errorf("Failed to get S3 object %s: %v", decodedKey, err)
		http.Error(w, `{"error":"file not found"}`, http.StatusNotFound)
		return
	}
	defer result.Body.Close()

	// Get file metadata
	fileName := filepath.Base(decodedKey)

	// Всегда отдаём файл как вложение и определяем Content-Type только по
	// белому списку расширений, а не по метаданным из S3: иначе HTML/SVG из
	// хранилища исполнялся бы в origin сервиса (same-origin XSS).
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if cd := mime.FormatMediaType("attachment", map[string]string{"filename": fileName}); cd != "" {
		w.Header().Set("Content-Disposition", cd)
	} else {
		w.Header().Set("Content-Disposition", "attachment")
	}

	ext := strings.ToLower(filepath.Ext(fileName))
	contentType := "application/octet-stream"
	switch ext {
	case ".txt", ".log", ".dat":
		contentType = "text/plain; charset=utf-8"
	case ".json":
		contentType = "application/json"
	case ".png":
		contentType = "image/png"
	case ".jpg", ".jpeg":
		contentType = "image/jpeg"
	case ".gif":
		contentType = "image/gif"
	case ".webp":
		contentType = "image/webp"
	case ".pdf":
		contentType = "application/pdf"
	case ".zip":
		contentType = "application/zip"
	}
	w.Header().Set("Content-Type", contentType)

	if result.ContentLength != nil {
		w.Header().Set("Content-Length", fmt.Sprintf("%d", *result.ContentLength))
	}

	// Stream file to response
	_, err = io.Copy(w, result.Body)
	if err != nil {
		h.logger.Errorf("Failed to stream file %s: %v", decodedKey, err)
	}
}

func (h *handler) GetPresignedURL(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
	// 1. Аутентификация
	uid, err := h.authenticateRequest(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}

	// 2. Получаем S3-ключ из query-параметра (не из path!)
	s3Key := r.URL.Query().Get("key")
	if s3Key == "" {
		http.Error(w, `{"error":"key parameter is required"}`, http.StatusBadRequest)
		return
	}

	// 3. Проверяем, что файл принадлежит пользователю
	// Ключ должен начинаться с users/{uid}/
	expectedPrefix := fmt.Sprintf("users/%s/", uid)
	if !strings.HasPrefix(s3Key, expectedPrefix) {
		h.logger.Warnf("User %s attempted to access unauthorized key: %s", uid, s3Key)
		http.Error(w, `{"error":"access denied"}`, http.StatusForbidden)
		return
	}

	// 4. Генерируем presigned URL (15 минут)
	presignClient := s3.NewPresignClient(h.s3Client)
	presignedReq, err := presignClient.PresignGetObject(r.Context(), &s3.GetObjectInput{
		Bucket: aws.String(os.Getenv("AWS_S3_BUCKET_NAME")),
		Key:    aws.String(s3Key),
	}, func(o *s3.PresignOptions) {
		o.Expires = 15 * time.Minute
	})
	if err != nil {
		h.logger.Errorf("Failed to generate presigned URL for %s: %v", s3Key, err)
		http.Error(w, `{"error":"failed to generate download link"}`, http.StatusInternalServerError)
		return
	}

	// 5. Возвращаем ссылку
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{
		"download_url": presignedReq.URL,
		"expires_in":   "900",
	})
}

// GetSolutionStatus fetches the status.json file from S3 for a solution
func (h *handler) GetSolutionStatus(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
	// 1. Аутентификация
	uid, err := h.authenticateRequest(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}

	// 2. Получаем solutionID из параметров URL
	solutionID := ps.ByName("solutionID")
	if solutionID == "" || !isValidSolutionID(solutionID) {
		http.Error(w, `{"error":"solution_id is required"}`, http.StatusBadRequest)
		return
	}

	// 3. Формируем S3 ключ для status.json
	s3Key := fmt.Sprintf("users/%s/solutions/%s/status.json", uid, solutionID)
	bucketName := os.Getenv("AWS_S3_BUCKET_NAME")

	// 4. Получаем файл из S3 с таймаутом
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	getInput := &s3.GetObjectInput{
		Bucket: aws.String(bucketName),
		Key:    aws.String(s3Key),
	}

	result, err := h.s3Client.GetObject(ctx, getInput)
	if err != nil {
		// Check if it's a "not found" error - AWS SDK v2 uses different error types
		errStr := err.Error()
		h.logger.Infof("S3 GetObject error for %s: %v", s3Key, err)
		if strings.Contains(errStr, "NotFound") ||
			strings.Contains(errStr, "NoSuchKey") ||
			strings.Contains(errStr, "404") ||
			strings.Contains(errStr, "Not Found") ||
			strings.Contains(errStr, "timeout") ||
			strings.Contains(errStr, "context deadline exceeded") {
			// Return a default status if file doesn't exist or timeout
			h.logger.Infof("Status file not found or timeout for %s, returning default", s3Key)
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]interface{}{
				"status":      "unknown",
				"message":     "Status file not found",
				"solution_id": solutionID,
			})
			return
		}
		h.logger.Errorf("Failed to get S3 object %s: %v", s3Key, err)
		http.Error(w, `{"error":"failed to fetch status"}`, http.StatusInternalServerError)
		return
	}
	defer result.Body.Close()

	// 5. Читаем и парсим JSON с таймаутом
	readCtx, readCancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer readCancel()

	body, err := io.ReadAll(io.LimitReader(result.Body, 1024*1024)) // Limit to 1MB
	if err != nil {
		h.logger.Errorf("Failed to read status file %s: %v", s3Key, err)
		http.Error(w, `{"error":"failed to read status"}`, http.StatusInternalServerError)
		return
	}

	// Check if context was cancelled during read
	select {
	case <-readCtx.Done():
		h.logger.Warnf("Read timeout for status file %s", s3Key)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"status":      "unknown",
			"message":     "Status read timeout",
			"solution_id": solutionID,
		})
		return
	default:
	}

	// Статус задачи в Firestore мог остаться pending: воркеры пишут только
	// status.json. Синхронизируем запись, чтобы лимит и очередь освобождались
	// сразу, не дожидаясь следующей попытки загрузки.
	h.syncTaskFromSolutionStatus(r.Context(), uid, solutionID, body)

	// 6. Возвращаем статус как есть (предполагаем, что это валидный JSON)
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}

// publishTask публикует сообщение задачи в очередь инверсии с одной повторной
// попыткой: если канал умер прямо во время публикации, Manager при втором
// обращении переподключится.
func (h *handler) publishTask(ctx context.Context, body []byte) error {
	return h.publishToQueue(ctx, body, rabbitmq.QueueCalculation)
}

// publishToQueue публикует сообщение в произвольную очередь (с одним ретраем).
func (h *handler) publishToQueue(ctx context.Context, body []byte, queue string) error {
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		err := h.rabbit.WithChannel(func(ch *amqp.Channel) error {
			pubCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			return ch.PublishWithContext(
				pubCtx,
				"",
				queue, // routing key (имя очереди)
				false, // mandatory
				false, // immediate
				amqp.Publishing{
					ContentType: "application/json",
					Body:        body,
					// Очередь durable, но без persistent-флага сообщения теряются
					// при перезапуске брокера — задача исчезла бы без следа
					DeliveryMode: amqp.Persistent,
				})
		})
		if err == nil {
			return nil
		}
		lastErr = err
		h.logger.Errorf("Publish attempt %d to %q failed: %v", attempt+1, queue, err)
	}
	return lastErr
}

var monitoredQueues = []string{
	rabbitmq.QueueCalculation,
	rabbitmq.QueuePhoenixConversion,
}

// inspectQueues запрашивает состояние всех очередей с одной повторной попыткой
// (канал мог умереть прямо перед вызовом — Manager переподключится).
func (h *handler) inspectQueues() (map[string]amqp.Queue, error) {
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		queues := make(map[string]amqp.Queue, len(monitoredQueues))
		err := h.rabbit.WithChannel(func(ch *amqp.Channel) error {
			for _, name := range monitoredQueues {
				q, err := ch.QueueDeclarePassive(
					name,
					true,  // durable — как у реальной очереди
					false, // autoDelete
					false, // exclusive
					false, // noWait
					nil,
				)
				if err != nil {
					return err
				}
				queues[name] = q
			}
			return nil
		})
		if err == nil {
			return queues, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

// inspectQueuesCached отдаёт кратковременный снимок статистики очередей.
// Мьютекс удерживается на время запроса к брокеру, поэтому одновременные
// опросы из нескольких браузеров ждут один результат, а не запускают
// параллельные QueueDeclarePassive / переподключения.
func (h *handler) inspectQueuesCached() (map[string]amqp.Queue, error) {
	h.queueStatsMu.Lock()
	defer h.queueStatsMu.Unlock()

	if h.queueStats != nil && time.Since(h.queueStats.at) < queueStatsTTL {
		return h.queueStats.queues, h.queueStats.err
	}

	queues, err := h.inspectQueues()
	h.queueStats = &queueStatsSnapshot{queues: queues, err: err, at: time.Now()}
	return queues, err
}

// inspectQueueCached сохранён как совместимый helper расчётной очереди.
func (h *handler) inspectQueueCached() (amqp.Queue, error) {
	queues, err := h.inspectQueuesCached()
	if err != nil {
		return amqp.Queue{}, err
	}
	return queues[rabbitmq.QueueCalculation], nil
}

func buildQueueStatsResponse(queues map[string]amqp.Queue) map[string]interface{} {
	queuesJSON := make(map[string]interface{}, len(monitoredQueues))
	totalConsumers := 0
	totalMessages := 0
	for _, name := range monitoredQueues {
		q := queues[name]
		totalConsumers += q.Consumers
		totalMessages += q.Messages
		queuesJSON[name] = map[string]interface{}{
			"active_consumers": q.Consumers,
			"messages_pending": q.Messages,
			"queue_ready":      true,
		}
	}

	calculation := queues[rabbitmq.QueueCalculation]
	return map[string]interface{}{
		// Верхнеуровневые поля сохранены для совместимости со старым API/UI:
		// это очередь расчёта.
		"active_consumers":       calculation.Consumers,
		"messages_pending":       calculation.Messages,
		"total_active_consumers": totalConsumers,
		"total_messages_pending": totalMessages,
		"queues":                 queuesJSON,
		"queue_ready":            true,
	}
}

// GetQueueStats возвращает состояние обеих RabbitMQ-очередей и, если запрос
// аутентифицирован, место активной задачи текущего пользователя.
func (h *handler) GetQueueStats(w http.ResponseWriter, r *http.Request, _ httprouter.Params) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Expires", "0")
	w.Header().Add("Vary", "Authorization")

	if h.rabbit == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"active_consumers": 0,
			"queue_ready":      false,
			"message":          "RabbitMQ is not configured",
		})
		return
	}

	queues, err := h.inspectQueuesCached()
	if err != nil {
		h.logger.Errorf("Failed to inspect RabbitMQ queues: %v", err)
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"active_consumers": 0,
			"queue_ready":      false,
			"message":          "RabbitMQ is not available",
		})
		return
	}

	body := buildQueueStatsResponse(queues)

	// Статистика очередей публична, а персональная позиция добавляется только
	// при валидном Firebase-токене. Невалидный/просроченный токен не должен
	// ломать виджет: отдаём общие счётчики без user_task.
	uid, _, authenticated := AuthInfoFromContext(r.Context())
	if !authenticated && r.Header.Get("Authorization") != "" && h.authClient != nil {
		verifiedUID, verifyErr := h.authenticateRequest(r)
		if verifyErr == nil {
			uid, authenticated = verifiedUID, true
		} else {
			h.logger.Infof("Queue stats request with invalid token continues without user position: %v", verifyErr)
		}
	}
	if authenticated && uid != "" && h.firebaseApp != nil {
		queueLengths := make(map[string]int, len(monitoredQueues))
		for name, q := range queues {
			queueLengths[name] = q.Messages
		}
		userTask, infoErr := h.GetUserTaskInfo(r.Context(), uid, queueLengths)
		if infoErr != nil {
			h.logger.Warnf("Failed to get queue position for user %s: %v", uid, infoErr)
		} else if userTask != nil {
			body["user_task"] = userTask
		}
	}

	json.NewEncoder(w).Encode(body)
}

// Register регистрирует маршруты для обработчиков.
func (h *handler) Register(router *httprouter.Router) {
	// === МАРШРУТЫ С :solutionID (должны быть вместе) ===
	router.POST("/api/users/self/solutions/:solutionID/upload", h.UploadSolutionFile)
	router.POST("/api/users/self/solutions/:solutionID/raw-upload", h.UploadRawPhoenixData)
	router.GET("/api/users/self/solutions/:solutionID/files", h.GetSolutionFiles)
	router.GET("/api/users/self/solutions/:solutionID/files/*fileKey", h.GetSolutionFile)
	router.GET("/api/users/self/solutions/:solutionID", h.GetSolutionByID)
	router.GET("/api/users/self/solutions/:solutionID/status", h.GetSolutionStatus)
	// История версий результатов (все архивы запусков) и перезапуск расчёта
	router.GET("/api/users/self/solutions/:solutionID/versions", h.GetSolutionVersions)
	router.POST("/api/users/self/solutions/:solutionID/rerun", h.RerunSolution)

	// === ОБЩИЕ МАРШРУТЫ ===
	router.GET("/api/users/self/solutions", h.GetSolutions)
	router.POST("/api/users/self/solutions", h.CreateSolution)
	router.POST(getOrCreateUserURL, h.GetOrCreateUser)

	// === НОВЫЙ ПУТЬ ДЛЯ СКАЧИВАНИЯ (вне иерархии /solutions/:id) ===
	// ❗ ВАЖНО: Этот маршрут НЕ должен содержать :solutionID,
	// чтобы не конфликтовать с остальными
	router.GET("/api/users/self/downloads/url", h.GetPresignedURL)

	// === СИСТЕМНЫЕ МАРШРУТЫ ===
	router.GET("/api/system/stats", h.GetQueueStats)
}

// UploadRawPhoenixData принимает zip-архив с сырыми данными Phoenix (TBL + Cal + .bin),
// опционально — JSON-метаданные станции. Архив и метаданные загружаются в S3 под
// префиксом raw/, задача ставится в очередь phoenix_conversion_tasks.
func (h *handler) UploadRawPhoenixData(w http.ResponseWriter, r *http.Request, ps httprouter.Params) {
	uid, err := h.authenticateRequest(r)
	if err != nil {
		writeAuthError(w, err)
		return
	}
	solutionID := ps.ByName("solutionID")
	if solutionID == "" || !isValidSolutionID(solutionID) {
		http.Error(w, "Solution ID is required", http.StatusBadRequest)
		return
	}
	h.logger.Infof("Raw upload request from UID %s for solution %s", uid, solutionID)

	if h.rejectIfUserHasActiveTask(w, r, uid) {
		return
	}

	release, ok := h.acquireUploadSlot()
	if !ok {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"server is busy","message":"too many concurrent uploads, please try again later"}`))
		return
	}
	defer release()

	// Ограничиваем общий размер тела запроса (до 1 ГБ). ParseMultipartForm
	// хранит до 32 МБ в памяти, остальное — во временных файлах.
	const maxUploadSize int64 = 1 << 30 // 1 GB
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadSize)
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		h.logger.Errorf("Failed to parse multipart form for raw-upload: %v", err)
		http.Error(w, "File too large or invalid form", http.StatusBadRequest)
		return
	}
	if r.MultipartForm != nil {
		// Удаляем временные файлы больших multipart-частей после обработки
		defer r.MultipartForm.RemoveAll()
	}

	file, fileHeader, err := r.FormFile("file")
	if err != nil {
		h.logger.Errorf("Failed to get 'file' field from raw-upload form: %v", err)
		http.Error(w, "Missing 'file' field", http.StatusBadRequest)
		return
	}
	defer file.Close()

	filename := sanitizeUploadFilename(fileHeader.Filename)
	if filename == "" || filename == "." {
		http.Error(w, "Filename is missing", http.StatusBadRequest)
		return
	}
	if strings.ToLower(filepath.Ext(filename)) != ".zip" {
		http.Error(w, "Only .zip files are allowed", http.StatusBadRequest)
		return
	}

	if h.s3Client == nil {
		h.logger.Error("S3 client is not initialized in UploadRawPhoenixData")
		http.Error(w, "Internal server error: S3 client not available", http.StatusInternalServerError)
		return
	}
	if h.rabbit == nil {
		h.logger.Error("RabbitMQ manager is not initialized in UploadRawPhoenixData")
		http.Error(w, "Internal server error: RabbitMQ channel not available", http.StatusInternalServerError)
		return
	}

	bucket := os.Getenv("AWS_S3_BUCKET_NAME")
	rawKey := fmt.Sprintf("users/%s/solutions/%s/raw/%s", uid, solutionID, filename)

	putInput := &s3.PutObjectInput{
		Bucket:        aws.String(bucket),
		Key:           aws.String(rawKey),
		Body:          file,
		ContentLength: aws.Int64(fileHeader.Size),
	}
	if _, err := h.s3Client.PutObject(r.Context(), putInput); err != nil {
		h.logger.Errorf("Failed to upload raw zip to S3 (%s): %v", rawKey, err)
		http.Error(w, "Failed to upload file to S3", http.StatusInternalServerError)
		return
	}
	h.logger.Infof("Raw zip uploaded to S3: %s (%d bytes)", rawKey, fileHeader.Size)

	// Опциональные метаданные станции (JSON из браузерного конвертера)
	var metadataKey string
	var metaVal string
	if r.MultipartForm != nil {
		if vals := r.MultipartForm.Value["metadata"]; len(vals) > 0 {
			metaVal = vals[0]
		}
	}
	if strings.TrimSpace(metaVal) != "" {
		if len(metaVal) > maxMetadataSize {
			http.Error(w, "metadata is too large", http.StatusRequestEntityTooLarge)
			return
		}
		metadataKey = fmt.Sprintf("users/%s/solutions/%s/raw/station_metadata.json", uid, solutionID)
		metaInput := &s3.PutObjectInput{
			Bucket:      aws.String(bucket),
			Key:         aws.String(metadataKey),
			Body:        strings.NewReader(metaVal),
			ContentType: aws.String("application/json"),
		}
		if _, err := h.s3Client.PutObject(r.Context(), metaInput); err != nil {
			h.logger.Errorf("Failed to upload station metadata to S3 (%s): %v", metadataKey, err)
			// Не фатально: потребитель сможет прочитать TBL сам
		} else {
			h.logger.Infof("Station metadata uploaded to S3: %s", metadataKey)
		}
	}

	timestamp := time.Now().Unix()
	taskID, err := h.CreateTaskWithQueue(r.Context(), uid, solutionID, rawKey, rabbitmq.QueuePhoenixConversion, timestamp)
	if err != nil {
		h.writeCreateTaskError(w, uid, err)
		return
	}
	if serr := h.writeQueuedStatus(r.Context(), uid, solutionID, taskID); serr != nil {
		h.logger.Errorf("Failed to write queued status for raw-upload %s: %v", solutionID, serr)
		h.failTaskAfterSubmissionError(r.Context(), taskID)
		http.Error(w, "Failed to write queued status", http.StatusInternalServerError)
		return
	}

	message := map[string]interface{}{
		"user_id":      uid,
		"solution_id":  solutionID,
		"s3_file_key":  rawKey,
		"metadata_key": metadataKey,
		"task_id":      taskID,
		"timestamp":    timestamp,
	}
	body, err := json.Marshal(message)
	if err != nil {
		h.logger.Errorf("Failed to marshal raw-upload message: %v", err)
		h.failTaskAfterSubmissionError(r.Context(), taskID)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}
	if err := h.publishToQueue(r.Context(), body, rabbitmq.QueuePhoenixConversion); err != nil {
		h.logger.Errorf("Failed to publish raw-upload message to %s: %v", rabbitmq.QueuePhoenixConversion, err)
		h.failTaskAfterSubmissionError(r.Context(), taskID)
		if werr := h.writeFailedStatus(r.Context(), uid, solutionID, taskID, "queue publish failed"); werr != nil {
			h.logger.Errorf("Failed to write failed status for raw-upload %s: %v", solutionID, werr)
		}
		http.Error(w, "Failed to send task to queue", http.StatusInternalServerError)
		return
	}
	h.logger.Infof("Raw-upload task published to %s: user=%s solution=%s key=%s task=%s",
		rabbitmq.QueuePhoenixConversion, uid, solutionID, rawKey, taskID)

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"message": "Raw data uploaded successfully",
		"s3_key":  rawKey,
		"task_id": taskID,
		"queue":   rabbitmq.QueuePhoenixConversion,
	})
}
