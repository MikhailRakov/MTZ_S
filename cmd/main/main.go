// cmd/main/app.go
package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"time"

	"3dmtzinversionservice/internal/config"
	"3dmtzinversionservice/internal/middleware"
	"3dmtzinversionservice/internal/rabbitmq"
	"3dmtzinversionservice/internal/user"
	"3dmtzinversionservice/pkg/logging"

	firebase "firebase.google.com/go/v4"
	"firebase.google.com/go/v4/auth"

	"github.com/joho/godotenv"
	"github.com/julienschmidt/httprouter"

	/////aws
	"github.com/aws/aws-sdk-go-v2/aws"
	aws_conf "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

var (
	ctx         = context.Background()
	firebaseApp *firebase.App
	authClient  *auth.Client
)

// NewS3Client создает клиент S3 с указанными ключами
func initS3Client() *s3.Client {
	logger := logging.GetLogger()

	// Загрузка конфигурации из переменных окружения или файла
	endpoint := os.Getenv("AWS_S3_ENDPOINT")      // e.g., https://s3.selectel.ru
	region := os.Getenv("AWS_S3_REGION")          // e.g., ru-1
	bucketName := os.Getenv("AWS_S3_BUCKET_NAME") // Не используется в initS3Client, но может быть нужна позже
	accessKeyID := os.Getenv("AWS_ACCESS_KEY_ID")
	secretAccessKey := os.Getenv("AWS_SECRET_ACCESS_KEY")

	if endpoint == "" || region == "" || bucketName == "" || accessKeyID == "" || secretAccessKey == "" {
		logger.Fatal("S3 configuration environment variables are not set")
	}

	// --- НОВЫЙ СПОСОБ: Загрузка базовой конфигурации БЕЗ endpoint ---
	// НЕ ИСПОЛЬЗУЕМ config.WithEndpointResolverWithOptions
	awsCfg, err := aws_conf.LoadDefaultConfig(context.TODO(),
		aws_conf.WithRegion(region),
		aws_conf.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(accessKeyID, secretAccessKey, "")),
		// УБРАЛИ: config.WithEndpointResolverWithOptions и т.д.
	)
	if err != nil {
		logger.Fatalf("unable to load SDK config, %v", err)
	}

	// --- НОВЕЙШИЙ СПОСОБ: Создание S3 клиента с кастомным endpoint через опцию BaseEndpoint ---
	// Используем опцию BaseEndpoint напрямую в s3.Options
	s3Client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		o.Region = region // Убедимся, что регион установлен
		// УСТАНАВЛИВАЕМ БАЗОВЫЙ ЭНДПОИНТ НАПРЯМУЮ
		o.BaseEndpoint = aws.String(endpoint) // <-- Это НОВЫЙ РЕКОМЕНДОВАННЫЙ СПОСОБ
		// o.UsePathStyle = true // Например, если S3-совместимое хранилище требует path-style
	})
	// --- КОНЕЦ НОВЕЙШЕГО СПОСОБА ---

	logger.Info("S3 client initialized successfully")
	return s3Client
}

func main() {

	if err := godotenv.Load(); err != nil {
		// log.Println("INFO: No .env file found in current directory. Using system environment variables.")
		// Или log.Fatalf, если .env обязателен
		log.Println("INFO: No .env file found in current directory. Using system environment variables.")
		// os.Getenv будет искать в системной среде, что нормально, если переменные установлены.
	} else {
		log.Println("INFO: .env file loaded successfully.")
	}

	logger := logging.GetLogger()
	logger.Info("initFirebase")
	initFirebase()

	logger.Info("Init s3Client")

	s3Client := initS3Client()

	logger.Info("Create Router")
	router := httprouter.New()

	// Middleware для установки правильных MIME типов и кэширования статики.
	// JS/CSS/HTML всегда должны проверяться на свежесть: ES-модули не
	// версионируются хешами, поэтому после деплоя браузер не должен сутки
	// исполнять старые файлы рядом с новыми.
	setContentType := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Определяем MIME тип по расширению файла
			ext := filepath.Ext(r.URL.Path)
			switch ext {
			case ".js":
				w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			case ".css":
				w.Header().Set("Content-Type", "text/css; charset=utf-8")
			case ".json":
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
			case ".html":
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
			}
			// no-cache = браузер проверяет свежесть через ETag; неизменные файлы
			// получают дешёвый 304, а после деплоя сразу подтягивается новая версия.
			switch ext {
			case ".js", ".css", ".html":
				w.Header().Set("Cache-Control", "no-cache, must-revalidate")
			}
			next.ServeHTTP(w, r)
		})
	}

	// Статические файлы с правильными MIME типами
	jsHandler := setContentType(http.FileServer(http.Dir("front/js/")))
	cssHandler := setContentType(http.FileServer(http.Dir("front/css/")))

	router.Handler(http.MethodGet, "/js/*filepath", http.StripPrefix("/js/", jsHandler))
	router.Handler(http.MethodGet, "/css/*filepath", http.StripPrefix("/css/", cssHandler))

	//router.GET("//js/config/firebase-config.js", serveFirebaseConfigJS)

	// Маршруты для HTML страниц.
	// no-cache обязателен: иначе браузер может смешать старую HTML-разметку
	// с новыми JS-модулями (или наоборот) после деплоя.
	serveHTMLNoCache := func(file string) func(http.ResponseWriter, *http.Request, httprouter.Params) {
		return func(w http.ResponseWriter, r *http.Request, _ httprouter.Params) {
			w.Header().Set("Cache-Control", "no-cache, must-revalidate")
			http.ServeFile(w, r, file)
		}
	}
	router.GET("/", serveHTMLNoCache("front/index.html"))
	router.GET("/login.html", serveHTMLNoCache("front/login.html"))
	router.GET("/dashboard.html", serveHTMLNoCache("front/dashboard.html"))

	///icon

	// /front/* — только безопасная статика: отдаём с правильными MIME/кэшем,
	// но блокируем отладочные страницы (mesh.html, test-*.html и т.п.), наборы
	// тестов js/tests и всё, что не входит в белый список расширений.
	frontFS := setContentType(http.StripPrefix("/front/", http.FileServer(http.Dir("front"))))
	router.Handler(http.MethodGet, "/front/*filepath", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isFrontPathBlocked(r.URL.Path) {
			http.NotFound(w, r)
			return
		}
		frontFS.ServeHTTP(w, r)
	}))

	// Чтобы иконка в корне тоже работала (если href="a_ficon.gif")
	router.GET("/a_ficon.gif", func(w http.ResponseWriter, r *http.Request, _ httprouter.Params) {
		http.ServeFile(w, r, "front/a_ficon.gif")
	})

	// Маршрут для проверки токена Firebase
	router.POST("/auth/firebase/verify", handleFirebaseTokenVerification)
	cfg := config.GetConfig_app()

	// RabbitMQ с автопереподключением: сервер стартует даже при недоступном
	// брокере и восстанавливает связь при первом же обращении (виджет
	// очереди и публикация задач больше не умирают навсегда после обрыва).
	rabbitMgr := rabbitmq.NewManager(os.Getenv("RABBITMQ_URL"), rabbitmq.QueueCalculation, logger)
	rabbitMgr.AddQueue(rabbitmq.QueuePhoenixConversion)
	if _, err := rabbitMgr.Channel(); err != nil {
		logger.Errorf("RabbitMQ is not available at startup: %v — will reconnect on demand", err)
	}

	// Rate limiting. Раньше лимитер создавался, но не был подключён ни к
	// одному маршруту. Теперь:
	//  - apiLimiter: 120 запросов/мин на пользователя (UID из проверенного
	//    Firebase-токена), а для неаутентифицированных запросов — на IP;
	//  - strictLimiter: 30 запросов/мин на IP для криптопроверки токена
	//    (/auth/firebase/verify) и статистики очереди (/api/system/stats).
	apiLimiter := middleware.NewRateLimiter(120, time.Minute)
	strictLimiter := middleware.NewRateLimiter(30, time.Minute)
	defer apiLimiter.Stop()
	defer strictLimiter.Stop()
	logger.Info("Rate limiters initialized: 120 req/min per user (API), 30 req/min per IP (strict endpoints)")

	if len(allowedEmailDomains()) == 0 && len(allowedEmails()) == 0 {
		logger.Warn("ALLOWED_EMAIL_DOMAINS/ALLOWED_EMAILS не заданы — доступ разрешён любому Google-аккаунту (открытая регистрация)")
	} else {
		logger.Info("Email allowlist enabled for authentication")
	}

	logger.Info("register user handler")
	handler := user.NewHandler(logger, firebaseApp, authClient, rabbitMgr, s3Client)
	handler.Register(router)

	defer rabbitMgr.Close() // Закрываем соединение при завершении

	// Собираем цепочку middleware: security headers → лимиты → email
	// allowlist → маршрутизатор.
	isAPI := func(r *http.Request) bool {
		p := r.URL.Path
		return strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/auth/")
	}
	isStrict := func(r *http.Request) bool {
		switch r.URL.Path {
		case "/auth/firebase/verify", "/api/system/stats":
			return true
		}
		return false
	}
	userKey := func(r *http.Request) string {
		uid, _, ok := verifyBearer(r)
		if !ok {
			return ""
		}
		return "uid:" + uid
	}

	var chain http.Handler = router
	chain = middleware.PathRateLimit(strictLimiter, isStrict, nil)(chain)
	chain = middleware.PathRateLimit(apiLimiter, isAPI, userKey)(chain)
	chain = authContextMiddleware(chain)
	chain = middleware.SecurityHeaders(chain)

	logger.Info("Starting server...")
	start(chain, cfg)

}

// verifyBearer проверяет Firebase ID token из заголовка Authorization.
func verifyBearer(r *http.Request) (uid, email string, ok bool) {
	if uid, email, ok := user.AuthInfoFromContext(r.Context()); ok {
		return uid, email, true
	}
	authHeader := r.Header.Get("Authorization")
	const bearerPrefix = "Bearer "
	if !strings.HasPrefix(authHeader, bearerPrefix) {
		return "", "", false
	}
	idToken := strings.TrimSpace(authHeader[len(bearerPrefix):])
	if idToken == "" || authClient == nil {
		return "", "", false
	}
	token, err := authClient.VerifyIDToken(r.Context(), idToken)
	if err != nil {
		return "", "", false
	}
	if e, eok := token.Claims["email"].(string); eok {
		email = e
	}
	return token.UID, email, true
}

func splitEnvList(name string) []string {
	raw := os.Getenv(name)
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.ToLower(strings.TrimSpace(p))
		p = strings.TrimPrefix(p, "@")
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func allowedEmailDomains() []string { return splitEnvList("ALLOWED_EMAIL_DOMAINS") }
func allowedEmails() []string       { return splitEnvList("ALLOWED_EMAILS") }

// isEmailAllowed проверяет email по allowlist из окружения. Если ни
// ALLOWED_EMAIL_DOMAINS, ни ALLOWED_EMAILS не заданы — ограничения нет.
func isEmailAllowed(email string) bool {
	domains := allowedEmailDomains()
	emails := allowedEmails()
	if len(domains) == 0 && len(emails) == 0 {
		return true
	}
	e := strings.ToLower(strings.TrimSpace(email))
	for _, allowed := range emails {
		if e == allowed {
			return true
		}
	}
	at := strings.LastIndex(e, "@")
	if at < 0 || at == len(e)-1 {
		return false
	}
	domain := e[at+1:]
	for _, d := range domains {
		if domain == d {
			return true
		}
	}
	return false
}

// authContextMiddleware однократно проверяет Firebase-токен для
// пользовательского API, кладёт UID/email в контекст запроса (их используют
// лимитер и обработчики) и не пускает аккаунты не из allowlist
// (закрывает открытую регистрацию при заданных ALLOWED_EMAIL_DOMAINS/ALLOWED_EMAILS).
func authContextMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/users/self") {
			if uid, email, ok := verifyBearer(r); ok {
				r = r.WithContext(user.WithAuthInfo(r.Context(), uid, email))
				if (len(allowedEmailDomains()) > 0 || len(allowedEmails()) > 0) && !isEmailAllowed(email) {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusForbidden)
					_, _ = w.Write([]byte(`{"error":"access denied","message":"account is not allowed"}`))
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
