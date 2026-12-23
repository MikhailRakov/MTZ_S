package main

import (
	"3dmtzinversionservice/internal/user"
	"3dmtzinversionservice/pkg/logging"
	"encoding/json"
	"net/http"
	"os"

	firebase "firebase.google.com/go/v4"
	"github.com/julienschmidt/httprouter"
	"google.golang.org/api/option"
)

// ssss
func initFirebase() {
	logger := logging.GetLogger()

	// Проверка существования файла (по желанию, но полезно)
	// Путь к ключу: из env или дефолт для контейнера
	credPath := os.Getenv("FIREBASE_CREDENTIALS_PATH")
	if credPath == "" {
		credPath = "/app/serviceAccountKey.json" // дефолт для Docker
	}

	logger.Infof("Using Firebase credentials from: %s", credPath)

	opt := option.WithCredentialsFile(credPath)
	var err error

	// Инициализация Firebase App
	firebaseApp, err = firebase.NewApp(ctx, nil, opt)
	if err != nil {
		logger.Fatalf("error initializing firebase app: %v", err)
	}

	// Получение клиента Auth
	authClient, err = firebaseApp.Auth(ctx)
	if err != nil {
		logger.Fatalf("error getting Auth client: %v", err)
	}

	logger.Info("Firebase initialized successfully")
}

func serveFirebaseConfigJS(w http.ResponseWriter, r *http.Request, _ httprouter.Params) {

	http.ServeFile(w, r, "/js/config/firebase-config.js")
}

// handleFirebaseTokenVerification проверяет ID токен, полученный от клиента
func handleFirebaseTokenVerification(w http.ResponseWriter, r *http.Request, _ httprouter.Params) {
	logger := logging.GetLogger()

	if r.Method != http.MethodPost {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		IDToken string `json:"idToken"`
	}

	// Ограничиваем тело запроса: в нём только {"idToken": "..."}.
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10) // 64 KiB
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		logger.Errorf("Failed to decode request body: %v", err)
		http.Error(w, "Bad request", http.StatusBadRequest)
		return
	}

	if req.IDToken == "" {
		http.Error(w, "ID Token is required", http.StatusBadRequest)
		return
	}

	// Верификация токена через Firebase Admin SDK (контекст запроса, чтобы
	// клиент мог отменить проверку и она не жила дольше запроса).
	token, err := authClient.VerifyIDToken(r.Context(), req.IDToken)
	if err != nil {
		logger.Errorf("Failed to verify ID token: %v", err)
		http.Error(w, "Invalid ID token", http.StatusUnauthorized)
		return
	}

	// Тот же email allowlist, что и в API: иначе аккаунт вне списка получал
	// бы "success" и данные своих claims от этого эндпоинта.
	if !user.EmailClaimsAllowed(token.Claims) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"access denied","message":"account is not allowed"}`))
		return
	}

	logger.Infof("Verified user with UID: %s, Email: %v", token.UID, token.Claims["email"])

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status": "success",
		"uid":    token.UID,
		"claims": token.Claims,
	})
}
