package user

import (
	"archive/zip"
	"bytes"
	"strings"
	"testing"
)

func makeZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestSanitizeUploadFilename(t *testing.T) {
	cases := []struct {
		in, want string
	}{
		{"solution_data.zip", "solution_data.zip"},
		{"../../etc/passwd.zip", "passwd.zip"},
		{`C:\Users\x\solution_data.zip`, "solution_data.zip"},
		{"evil\"<script>.zip", "evil__script_.zip"},
		{"", ""},
		{"...", ""},
		{strings.Repeat("a", 300) + ".zip", strings.Repeat("a", maxUploadFilenameLen-len(".zip")) + ".zip"},
	}
	for _, tc := range cases {
		if got := sanitizeUploadFilename(tc.in); got != tc.want {
			t.Errorf("sanitizeUploadFilename(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestValidateSolutionZip(t *testing.T) {
	valid := makeZip(t, map[string]string{
		"Profiles.dat": "profiles",
		"folder/Coarse.dat": "coarse",
	})
	if err := validateSolutionZip(valid); err != nil {
		t.Fatalf("valid archive rejected: %v", err)
	}

	withScript := makeZip(t, map[string]string{
		"Profiles.dat":       "profiles",
		"run_AP3DMT_comp.sh": "echo pwned",
	})
	if err := validateSolutionZip(withScript); err == nil {
		t.Fatal("archive with script must be rejected")
	}

	withoutProfiles := makeZip(t, map[string]string{
		"Coarse.dat": "coarse",
	})
	if err := validateSolutionZip(withoutProfiles); err == nil {
		t.Fatal("archive without Profiles.dat must be rejected")
	}

	if err := validateSolutionZip([]byte("not a zip")); err == nil {
		t.Fatal("invalid zip must be rejected")
	}
}

func TestIsValidSolutionID(t *testing.T) {
	if !isValidSolutionID("h09olYI2ktaoCWQjxDIy") {
		t.Fatal("normal Firestore ID must be valid")
	}
	for _, bad := range []string{"", "../x", "a/b", "id with space", strings.Repeat("a", 129)} {
		if isValidSolutionID(bad) {
			t.Errorf("isValidSolutionID(%q) = true, want false", bad)
		}
	}
}
