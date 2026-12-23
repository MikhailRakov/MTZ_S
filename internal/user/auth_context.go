package user

import "context"

type authInfo struct {
	uid   string
	email string
}

type authContextKey struct{}

// WithAuthInfo кладёт результат проверки Firebase-токена в контекст запроса,
// чтобы middleware и обработчики не проверяли один и тот же токен повторно.
func WithAuthInfo(ctx context.Context, uid, email string) context.Context {
	return context.WithValue(ctx, authContextKey{}, authInfo{uid: uid, email: email})
}

// AuthInfoFromContext возвращает UID и email из уже проверенного токена.
func AuthInfoFromContext(ctx context.Context) (uid, email string, ok bool) {
	info, ok := ctx.Value(authContextKey{}).(authInfo)
	if !ok || info.uid == "" {
		return "", "", false
	}
	return info.uid, info.email, true
}
