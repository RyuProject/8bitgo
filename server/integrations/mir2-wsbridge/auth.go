package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base32"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	maxAuthBodyBytes  = 4096
	oauthCallbackPath = "/8bitgo-oauth-callback.html"
	tokenEndpoint     = "https://8bitgo.com/api/oauth/token"
	profileEndpoint   = "https://8bitgo.com/api/open/v1/me"
)

var verifierPattern = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)

type oauthLogin struct {
	clientID   string
	clientKey  string
	accountKey string
	origins    map[string]struct{}
	client     *http.Client
	tokenURL   string
	profileURL string
	semaphore  chan struct{}
}

type exchangeRequest struct {
	Code         string `json:"code"`
	CodeVerifier string `json:"codeVerifier"`
}

type tokenResponse struct {
	AccessToken string `json:"access_token"`
}

type profileResponse struct {
	Kind   string          `json:"kind"`
	UserID json.RawMessage `json:"user_id"`
}

type gameCredentials struct {
	Account  string `json:"account"`
	Password string `json:"password"`
}

func (o *oauthLogin) serveHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	origin := r.Header.Get("Origin")
	redirectURI, allowed := o.redirectForOrigin(origin)
	if !allowed {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Set("Vary", "Origin")
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		w.Header().Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST, OPTIONS")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/json") {
		http.Error(w, "application/json required", http.StatusUnsupportedMediaType)
		return
	}
	if o.clientID == "" || o.clientKey == "" || len(o.accountKey) < 32 {
		http.Error(w, "login service is not configured", http.StatusServiceUnavailable)
		return
	}
	if o.semaphore == nil {
		o.semaphore = make(chan struct{}, 20)
	}
	select {
	case o.semaphore <- struct{}{}:
		defer func() { <-o.semaphore }()
	default:
		http.Error(w, "login service is busy", http.StatusServiceUnavailable)
		return
	}

	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxAuthBodyBytes))
	decoder.DisallowUnknownFields()
	var input exchangeRequest
	if err := decoder.Decode(&input); err != nil || strings.TrimSpace(input.Code) != input.Code || len(input.Code) < 16 || len(input.Code) > 512 || !verifierPattern.MatchString(input.CodeVerifier) {
		http.Error(w, "invalid authorization response", http.StatusBadRequest)
		return
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		http.Error(w, "invalid authorization response", http.StatusBadRequest)
		return
	}

	credentials, err := o.exchange(r.Context(), input, redirectURI)
	if err != nil {
		// OAuth 令牌、用户 ID 和上游错误都不回传给浏览器或日志，避免泄露账号数据。
		http.Error(w, "8BitGo 登录验证失败，请重新登录", http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(credentials)
}

// 只允许配置中的 HTTPS 源，并由它生成固定回调路径。
// 这样正式域名和 Pages 预览各自使用同源回调，避免令牌端交换时回调 URI 与授权时不一致。
func (o *oauthLogin) redirectForOrigin(origin string) (string, bool) {
	if _, ok := o.origins[origin]; !ok {
		return "", false
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.Opaque != "" || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.String() != origin {
		return "", false
	}
	return origin + oauthCallbackPath, true
}

func (o *oauthLogin) exchange(parent context.Context, input exchangeRequest, redirectURI string) (gameCredentials, error) {
	tokenForm := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {o.clientID},
		"client_secret": {o.clientKey},
		"code":          {input.Code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {input.CodeVerifier},
	}
	ctx, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	tokenReq, err := http.NewRequestWithContext(ctx, http.MethodPost, o.endpoint(tokenEndpoint, o.tokenURL), strings.NewReader(tokenForm.Encode()))
	if err != nil {
		return gameCredentials{}, err
	}
	tokenReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	client := o.httpClient()
	tokenResp, err := client.Do(tokenReq)
	if err != nil {
		return gameCredentials{}, err
	}
	var token tokenResponse
	if tokenResp.StatusCode != http.StatusOK {
		_ = tokenResp.Body.Close()
		return gameCredentials{}, fmt.Errorf("token exchange rejected")
	}
	err = decodeLimitedJSON(tokenResp.Body, &token, 16*1024)
	if err != nil || token.AccessToken == "" || len(token.AccessToken) > 8192 {
		return gameCredentials{}, fmt.Errorf("invalid token response")
	}

	profileReq, err := http.NewRequestWithContext(ctx, http.MethodGet, o.endpoint(profileEndpoint, o.profileURL), nil)
	if err != nil {
		return gameCredentials{}, err
	}
	profileReq.Header.Set("Authorization", "Bearer "+token.AccessToken)
	profileResp, err := client.Do(profileReq)
	if err != nil {
		return gameCredentials{}, err
	}
	if profileResp.StatusCode != http.StatusOK {
		_ = profileResp.Body.Close()
		return gameCredentials{}, fmt.Errorf("profile lookup rejected")
	}
	var profile profileResponse
	if err := decodeLimitedJSON(profileResp.Body, &profile, 16*1024); err != nil || profile.Kind != "user" {
		return gameCredentials{}, fmt.Errorf("invalid user profile")
	}
	userID, err := parseUserID(profile.UserID)
	if err != nil {
		return gameCredentials{}, err
	}
	return credentialsForUser(o.accountKey, userID)
}

func (o *oauthLogin) endpoint(fallback, override string) string {
	if override != "" {
		return override
	}
	return fallback
}

func (o *oauthLogin) httpClient() *http.Client {
	if o.client != nil {
		return o.client
	}
	return &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
}

func decodeLimitedJSON(body io.ReadCloser, value any, limit int64) error {
	defer body.Close()
	reader := io.LimitReader(body, limit+1)
	data, err := io.ReadAll(reader)
	if err != nil || int64(len(data)) > limit {
		return fmt.Errorf("invalid upstream response")
	}
	return json.Unmarshal(data, value)
}

func parseUserID(raw json.RawMessage) (string, error) {
	var value string
	if json.Unmarshal(raw, &value) == nil && value != "" && len(value) <= 128 {
		return value, nil
	}
	var number json.Number
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if decoder.Decode(&number) == nil && number.String() != "" && len(number.String()) <= 128 {
		return number.String(), nil
	}
	return "", fmt.Errorf("invalid user identity")
}

func credentialsForUser(key, userID string) (gameCredentials, error) {
	if len(key) < 32 || userID == "" || len(userID) > 128 {
		return gameCredentials{}, fmt.Errorf("invalid credential mapping input")
	}
	account := deriveCredential(key, "mir2-account-v1", userID)
	password := deriveCredential(key, "mir2-password-v1", userID)
	return gameCredentials{Account: "u" + account[:9], Password: "p" + password[:9]}, nil
}

func deriveCredential(key, purpose, userID string) string {
	mac := hmac.New(sha256.New, []byte(key))
	_, _ = io.WriteString(mac, purpose+"\x00"+userID)
	encoded := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(mac.Sum(nil))
	return strings.ToLower(encoded)
}
