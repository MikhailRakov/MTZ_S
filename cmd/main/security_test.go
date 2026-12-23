package main

import "testing"

func TestIsEmailAllowedNoAllowlist(t *testing.T) {
	t.Setenv("ALLOWED_EMAIL_DOMAINS", "")
	t.Setenv("ALLOWED_EMAILS", "")
	if !isEmailAllowed("anyone@example.com") {
		t.Fatal("without allowlist any email must be allowed")
	}
}

func TestIsEmailAllowedDomainsAndEmails(t *testing.T) {
	t.Setenv("ALLOWED_EMAIL_DOMAINS", " @Company.com , mtz.ru ")
	t.Setenv("ALLOWED_EMAILS", "Boss@Gmail.com")

	if !isEmailAllowed("User@company.com") {
		t.Fatal("allowed domain must pass")
	}
	if !isEmailAllowed("user@MTZ.ru") {
		t.Fatal("allowed domain must be case-insensitive")
	}
	if !isEmailAllowed("boss@gmail.com") {
		t.Fatal("explicitly allowed email must pass")
	}
	if isEmailAllowed("stranger@gmail.com") {
		t.Fatal("non-allowed email must be rejected")
	}
	if isEmailAllowed("") {
		t.Fatal("empty email must be rejected when allowlist is set")
	}
}
