package user

import "testing"

func TestIsEmailAllowedAllowlist(t *testing.T) {
	t.Setenv("ALLOWED_EMAIL_DOMAINS", "mtz.ru, @company.com")
	t.Setenv("ALLOWED_EMAILS", "boss@gmail.com")

	if !EmailAllowlistConfigured() {
		t.Fatal("allowlist must be reported as configured")
	}
	if !IsEmailAllowed("user@mtz.ru") || !IsEmailAllowed("user@COMPANY.com") || !IsEmailAllowed("boss@gmail.com") {
		t.Fatal("allowed emails must pass")
	}
	if IsEmailAllowed("stranger@gmail.com") || IsEmailAllowed("") {
		t.Fatal("non-allowed email must be rejected")
	}
	if EmailClaimsAllowed(map[string]interface{}{"email": "stranger@gmail.com"}) {
		t.Fatal("claims of non-allowed user must be rejected")
	}
	if !EmailClaimsAllowed(map[string]interface{}{"email": "user@mtz.ru"}) {
		t.Fatal("claims of allowed user must pass")
	}
}

func TestIsEmailAllowedWithoutAllowlist(t *testing.T) {
	t.Setenv("ALLOWED_EMAIL_DOMAINS", "")
	t.Setenv("ALLOWED_EMAILS", "")
	if EmailAllowlistConfigured() {
		t.Fatal("allowlist must not be configured")
	}
	if !IsEmailAllowed("anyone@example.com") || !EmailClaimsAllowed(map[string]interface{}{}) {
		t.Fatal("without allowlist everything must be allowed")
	}
}
