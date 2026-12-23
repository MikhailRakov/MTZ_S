package main

import "testing"

func TestFrontPathBlocked(t *testing.T) {
	blocked := []string{
		"/front/mesh.html",
		"/front/coarse-generator.html",
		"/front/test-coarse-fixes.html",
		"/front/simpeg_converter.html",
		"/front/simpeg_js_converter.html",
		"/front/js/tests/coarseGenerator.test.js",
		"/front/js/tests/",
		"/front/./js/tests/coarseGenerator.test.js",
		"/front/js/../js/tests/coarseGenerator.test.js",
		"/front/.env",
		"/front/.git/config",
		"/front/README.md",
		"/front/js/main.go",
		"/front/",
	}
	for _, p := range blocked {
		if !isFrontPathBlocked(p) {
			t.Errorf("path %q must be blocked", p)
		}
	}

	allowed := []string{
		"/front/index.html",
		"/front/login.html",
		"/front/dashboard.html",
		"/front/js/main.js",
		"/front/js/utils/html.js",
		"/front/css/styles.css",
		"/front/a_ficon.gif",
	}
	for _, p := range allowed {
		if isFrontPathBlocked(p) {
			t.Errorf("path %q must be allowed", p)
		}
	}
}
