package main

import (
	"path"
	"strings"
)

// allowedFrontExt — расширения, которые вообще можно отдавать из /front/.
// Всё остальное (исходники, резервные копии, .env и т.п., случайно попавшие
// в папку) наружу не отдаётся.
var allowedFrontExt = map[string]bool{
	".html": true,
	".js":   true,
	".css":  true,
	".gif":  true,
	".png":  true,
	".svg":  true,
	".jpg":  true,
	".jpeg": true,
	".ico":  true,
	".json": true,
	".txt":  true,
}

// blockedFrontPages — отладочные/тестовые страницы и наборы тестов, которые
// не должны быть доступны на продакшене (на них нет ссылок из приложения).
var blockedFrontPages = map[string]bool{
	"/test-coarse-fixes.html":   true,
	"/mesh.html":                true,
	"/coarse-generator.html":    true,
	"/simpeg_converter.html":    true,
	"/simpeg_js_converter.html": true,
}

// isFrontPathBlocked возвращает true, если путь внутри /front/ нельзя отдавать:
// отладочные страницы, тесты JS, скрытые файлы и файлы с недопустимым
// расширением. Путь нормализуется, поэтому обходы вида /front/./js/tests/...
// или /front/js/tests/%2e%2e/... не проходят.
func isFrontPathBlocked(urlPath string) bool {
	p := strings.TrimPrefix(urlPath, "/front")
	p = strings.ReplaceAll(p, "\\", "/")
	clean := path.Clean("/" + p)
	lower := strings.ToLower(clean)
	if blockedFrontPages[lower] {
		return true
	}
	if lower == "/js/tests" || strings.HasPrefix(lower, "/js/tests/") {
		return true
	}
	for _, seg := range strings.Split(lower, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	ext := path.Ext(lower)
	return ext == "" || !allowedFrontExt[ext]
}
