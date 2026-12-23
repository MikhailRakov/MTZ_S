package user

import (
	"archive/zip"
	"bytes"
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
)

const (
	// maxConcurrentUploads — сколько одновременно идущих загрузок (axios/1 ГБ)
	// обслуживает инстанс; остальные получают 429, чтобы не исчерпать память и диск.
	maxConcurrentUploads = 4

	// Ограничения на solution_data.zip (должны совпадать с MTZ_MSQ consumer,
	// где выполняется окончательная безопасная распаковка).
	maxSolutionZipEntries   = 64
	maxSolutionZipFileSize  = 64 << 20  // 64 MiB на файл
	maxSolutionZipTotalSize = 128 << 20 // 128 MiB суммарно после распаковки

	maxUploadFilenameLen = 128
	maxMetadataSize      = 256 << 10 // 256 KiB
	maxSolutionNameLen   = 200
	maxSolutionsPerUser  = 500
)

// allowedSolutionArchiveFiles — белый список файлов в solution_data.zip.
// Всё остальное отклоняется: воркер распаковывает архив в APP_DIR, где лежат
// исполняемые скрипты, и не должен получать ничего лишнего.
var allowedSolutionArchiveFiles = map[string]struct{}{
	"profiles.dat": {},
	"coarse.dat":   {},
}

// validSolutionIDPattern — допустимые символы в ID решения/пользователя.
var validSolutionIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// sanitizeUploadFilename очищает имя загружаемого файла: оставляет только
// буквы/цифры и . _ - (пробел сохраняется), убирает путь и ведущие точки,
// ограничивает длину, сохраняя расширение.
func sanitizeUploadFilename(raw string) string {
	name := filepath.Base(strings.ReplaceAll(raw, "\\", "/"))
	var b strings.Builder
	for _, r := range name {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			b.WriteRune(r)
		case r == '.' || r == '_' || r == '-' || r == ' ':
			b.WriteRune(r)
		default:
			b.WriteRune('_')
		}
	}
	out := strings.TrimSpace(strings.TrimLeft(b.String(), "."))
	if out == "" || out == "." || out == ".." {
		return ""
	}
	return truncateFilename(out, maxUploadFilenameLen)
}

func truncateFilename(name string, max int) string {
	runes := []rune(name)
	if len(runes) <= max {
		return name
	}
	ext := filepath.Ext(name)
	extRunes := []rune(ext)
	baseRunes := runes[:len(runes)-len(extRunes)]
	limit := max - len(extRunes)
	if limit < 1 {
		limit = 1
	}
	if len(baseRunes) > limit {
		baseRunes = baseRunes[:limit]
	}
	return string(baseRunes) + ext
}

func isValidSolutionID(id string) bool {
	return validSolutionIDPattern.MatchString(id)
}

// validateSolutionZip проверяет solution_data.zip до загрузки в S3:
// корректный ZIP, только обычные файлы из белого списка, без path traversal
// и с ограничениями на количество/размер (защита от zip-bomb).
func validateSolutionZip(data []byte) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return fmt.Errorf("файл не является корректным ZIP-архивом")
	}
	if len(zr.File) == 0 {
		return fmt.Errorf("архив пуст")
	}
	if len(zr.File) > maxSolutionZipEntries {
		return fmt.Errorf("в архиве слишком много файлов (%d, максимум %d)", len(zr.File), maxSolutionZipEntries)
	}

	var total uint64
	hasProfiles := false
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if !f.Mode().IsRegular() {
			return fmt.Errorf("архив содержит недопустимый элемент %q", f.Name)
		}
		base := filepath.Base(strings.ReplaceAll(f.Name, "\\", "/"))
		if base == "" || base == "." || base == ".." {
			return fmt.Errorf("недопустимое имя файла в архиве: %q", f.Name)
		}
		lower := strings.ToLower(base)
		if _, ok := allowedSolutionArchiveFiles[lower]; !ok {
			return fmt.Errorf("недопустимый файл в архиве: %q (разрешены только Profiles.dat и Coarse.dat)", base)
		}
		if f.UncompressedSize64 > maxSolutionZipFileSize {
			return fmt.Errorf("файл %q в архиве слишком большой", base)
		}
		total += f.UncompressedSize64
		if total > maxSolutionZipTotalSize {
			return fmt.Errorf("суммарный размер распакованного архива слишком большой")
		}
		if lower == "profiles.dat" {
			hasProfiles = true
		}
	}
	if !hasProfiles {
		return fmt.Errorf("в архиве отсутствует Profiles.dat")
	}
	return nil
}
