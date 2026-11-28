package main

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNewSiteHandler(t *testing.T) {
	dir := t.TempDir()
	siteDir := filepath.Join(dir, "site")
	if err := os.MkdirAll(filepath.Join(siteDir, "fonts"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(siteDir, "index.html"), []byte("<!doctype html><title>AH</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	pubPath := filepath.Join(dir, "ah-public.json")
	persPath := filepath.Join(dir, "personal-basket.json")
	if err := os.WriteFile(pubPath, []byte(`{"live_count":100}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(persPath, []byte(`{"active_count":10}`), 0o600); err != nil {
		t.Fatal(err)
	}

	h := newSiteHandler(siteDir, pubPath, persPath)

	// Health check
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != "ok" {
		t.Fatalf("healthz got %d %q", rec.Code, rec.Body.String())
	}

	// Gzipped public JSON + ETag 304
	req := httptest.NewRequest(http.MethodGet, "/data/ah-public.json", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("public json got %d", rec.Code)
	}
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip Content-Encoding, got %q", rec.Header().Get("Content-Encoding"))
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatalf("expected ETag header")
	}
	gr, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	body, _ := io.ReadAll(gr)
	gr.Close()
	if string(body) != `{"live_count":100}` {
		t.Fatalf("unexpected unzipped body: %q", string(body))
	}

	req304 := httptest.NewRequest(http.MethodGet, "/data/ah-public.json", nil)
	req304.Header.Set("If-None-Match", etag)
	rec304 := httptest.NewRecorder()
	h.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified {
		t.Fatalf("expected 304 for matching ETag, got %d", rec304.Code)
	}

	// Personal JSON has private, no-store
	recPers := httptest.NewRecorder()
	h.ServeHTTP(recPers, httptest.NewRequest(http.MethodGet, "/local/personal-basket.json", nil))
	if recPers.Code != http.StatusOK || recPers.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("personal json got %d cache=%q", recPers.Code, recPers.Header().Get("Cache-Control"))
	}

	// Without personal JSON, /local/ returns 404
	hPub := newSiteHandler(siteDir, pubPath, "")
	rec404 := httptest.NewRecorder()
	hPub.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/local/personal-basket.json", nil))
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when personalJSON unset, got %d", rec404.Code)
	}
}
