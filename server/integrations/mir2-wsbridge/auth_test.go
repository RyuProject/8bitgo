package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestCredentialsForUserAreStableAndSeparated(t *testing.T) {
	first, err := credentialsForUser(strings.Repeat("k", 64), "user-42")
	if err != nil {
		t.Fatal(err)
	}
	second, err := credentialsForUser(strings.Repeat("k", 64), "user-42")
	if err != nil || first != second {
		t.Fatalf("same user must map to stable credentials: %#v %#v, %v", first, second, err)
	}
	other, err := credentialsForUser(strings.Repeat("k", 64), "user-43")
	if err != nil || first == other {
		t.Fatalf("different users must map to different credentials: %#v %#v, %v", first, other, err)
	}
	if len(first.Account) != 10 || len(first.Password) != 10 || first.Account[0] != 'u' || first.Password[0] != 'p' {
		t.Fatalf("credentials violate the game account format: %#v", first)
	}
}

func TestOAuthExchangeUsesServerSecretAndReturnsOnlyGameCredentials(t *testing.T) {
	const clientID = "official-client"
	const clientKey = "server-only-secret"
	const redirect = "https://mir2.8bitgo.com/8bitgo-oauth-callback.html"
	var tokenCalls, profileCalls int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			tokenCalls++
			if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" {
				t.Fatalf("unexpected token request: %s %s", r.Method, r.Header.Get("Content-Type"))
			}
			form, err := url.ParseQuery(readBody(t, r))
			if err != nil || form.Get("client_id") != clientID || form.Get("client_secret") != clientKey || form.Get("redirect_uri") != redirect || form.Get("code_verifier") == "" {
				t.Fatalf("invalid token request fields: %v", err)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"access_token":"opaque-token","token_type":"Bearer"}`))
		case "/me":
			profileCalls++
			if r.Header.Get("Authorization") != "Bearer opaque-token" {
				t.Fatal("user token must only be sent to the profile endpoint")
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"kind":"user","user_id":"user-42"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	o := &oauthLogin{
		clientID: clientID, clientKey: clientKey, accountKey: strings.Repeat("k", 64),
		tokenURL: upstream.URL + "/token", profileURL: upstream.URL + "/me",
	}
	got, err := o.exchange(context.Background(), exchangeRequest{Code: "authorization-code-long-enough", CodeVerifier: strings.Repeat("v", 43)}, redirect)
	if err != nil {
		t.Fatal(err)
	}
	want, _ := credentialsForUser(strings.Repeat("k", 64), "user-42")
	if got != want || tokenCalls != 1 || profileCalls != 1 {
		t.Fatalf("exchange result = %#v; calls token=%d profile=%d", got, tokenCalls, profileCalls)
	}
	encoded, _ := json.Marshal(got)
	if strings.Contains(string(encoded), clientKey) || strings.Contains(string(encoded), "opaque-token") || strings.Contains(string(encoded), "user-42") {
		t.Fatal("response must not contain the AppKey, OAuth token, or 8BitGo user ID")
	}
}

func TestAuthEndpointRequiresExactOriginAndNoStore(t *testing.T) {
	o := &oauthLogin{origins: map[string]struct{}{"https://mir2.8bitgo.com": {}}, semaphore: make(chan struct{}, 1)}
	handler := http.HandlerFunc(o.serveHTTP)
	request := httptest.NewRequest(http.MethodPost, "/auth/exchange", strings.NewReader(`{}`))
	request.Header.Set("Origin", "https://evil.example")
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden || recorder.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected cross-origin response: status=%d cache=%q", recorder.Code, recorder.Header().Get("Cache-Control"))
	}
}

func TestAuthEndpointUsesSameOriginCallbackForProductionAndPagesPreview(t *testing.T) {
	productionOrigin := "https://mir2.8bitgo.com"
	previewOrigin := "https://8bitgo-mir2.pages.dev"
	expectedRedirects := map[string]string{
		"production-authorization-code": productionOrigin + oauthCallbackPath,
		"preview-authorization-code":    previewOrigin + oauthCallbackPath,
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			if r.Method != http.MethodPost || r.ParseForm() != nil {
				http.Error(w, "invalid token request", http.StatusBadRequest)
				return
			}
			want, ok := expectedRedirects[r.Form.Get("code")]
			if !ok || r.Form.Get("redirect_uri") != want {
				http.Error(w, "redirect URI did not match the authorization origin", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"access_token":"opaque-token"}`))
		case "/me":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"kind":"user","user_id":"user-42"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	o := &oauthLogin{
		clientID: "official-client", clientKey: "server-only-secret", accountKey: strings.Repeat("k", 64),
		origins:  map[string]struct{}{productionOrigin: {}, previewOrigin: {}},
		tokenURL: upstream.URL + "/token", profileURL: upstream.URL + "/me",
	}
	handler := http.HandlerFunc(o.serveHTTP)
	for origin, code := range map[string]string{
		productionOrigin: "production-authorization-code",
		previewOrigin:    "preview-authorization-code",
	} {
		body, err := json.Marshal(exchangeRequest{Code: code, CodeVerifier: strings.Repeat("v", 43)})
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/auth/exchange", strings.NewReader(string(body)))
		request.Header.Set("Origin", origin)
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK || recorder.Header().Get("Access-Control-Allow-Origin") != origin {
			t.Fatalf("origin %q: status=%d allow-origin=%q body=%q", origin, recorder.Code, recorder.Header().Get("Access-Control-Allow-Origin"), recorder.Body.String())
		}
	}
}

func readBody(t *testing.T, r *http.Request) string {
	t.Helper()
	body, err := io.ReadAll(r.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}
