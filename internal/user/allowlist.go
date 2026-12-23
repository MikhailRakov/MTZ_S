package user

import (
	"os"
	"strings"
)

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

// EmailAllowlistConfigured сообщает, задан ли хотя бы один из списков
// ALLOWED_EMAIL_DOMAINS / ALLOWED_EMAILS.
func EmailAllowlistConfigured() bool {
	return len(splitEnvList("ALLOWED_EMAIL_DOMAINS")) > 0 || len(splitEnvList("ALLOWED_EMAILS")) > 0
}

// IsEmailAllowed проверяет email по allowlist из окружения. Если ни
// ALLOWED_EMAIL_DOMAINS, ни ALLOWED_EMAILS не заданы — ограничения нет.
func IsEmailAllowed(email string) bool {
	domains := splitEnvList("ALLOWED_EMAIL_DOMAINS")
	emails := splitEnvList("ALLOWED_EMAILS")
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

// EmailClaimsAllowed извлекает email из claims Firebase-токена и проверяет
// allowlist. Используется во всех местах, где токен проверяется вне
// HTTP-middleware (POST /api/users/self с токеном в теле, /auth/firebase/verify).
func EmailClaimsAllowed(claims map[string]interface{}) bool {
	if !EmailAllowlistConfigured() {
		return true
	}
	email, _ := claims["email"].(string)
	return IsEmailAllowed(email)
}
