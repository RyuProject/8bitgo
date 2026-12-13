package main

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	maxFrameBytes = 64 * 1024
	wsGUID        = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
)

type bridge struct {
	target  string
	origins map[string]struct{}
	limit   chan struct{}
}

func main() {
	addr := env("MIR2_WS_LISTEN", "127.0.0.1:7070")
	target := env("MIR2_TCP_ADDR", "127.0.0.1:7000")
	origins := parseOrigins(env("MIR2_WS_ALLOWED_ORIGINS", "https://mir2.8bitgo.com"))
	b := &bridge{target: target, origins: origins, limit: make(chan struct{}, 100)}
	mux := http.NewServeMux()
	mux.Handle("/ws", b)
	mux.HandleFunc("/_health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
	})
	login := oauthLogin{
		// 各官方游戏复用系统级密钥，但密钥只从服务器环境读取，不进入网页和仓库。
		clientID:   env("MIR2_8BITGO_CLIENT_ID", os.Getenv("STONEAGE_8BITGO_CLIENT_ID")),
		clientKey:  env("MIR2_8BITGO_APP_KEY", os.Getenv("STONEAGE_8BITGO_APP_KEY")),
		accountKey: strings.TrimSpace(os.Getenv("MIR2_ACCOUNT_HMAC_KEY")),
		// SDK 要求 redirectUri 与游戏页同源，令牌端又要求与授权时的 URI 完全相同；
		// 因此回调从已配置的精确 Origin 生成，不再固定到某一个 Pages 域名。
		origins:   origins,
		semaphore: make(chan struct{}, 20),
	}
	mux.HandleFunc("/auth/exchange", login.serveHTTP)
	server := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 8 * 1024}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-stop
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}()
	log.Printf("MIR2 WebSocket bridge listening on %s; TCP target %s", addr, target)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || r.URL.Path != "/ws" || !isWebSocketRequest(r) {
		http.Error(w, "websocket endpoint required", http.StatusBadRequest)
		return
	}
	if _, ok := b.origins[r.Header.Get("Origin")]; !ok {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	select {
	case b.limit <- struct{}{}:
		defer func() { <-b.limit }()
	default:
		http.Error(w, "too many connections", http.StatusServiceUnavailable)
		return
	}
	if r.Header.Get("Sec-WebSocket-Version") != "13" {
		http.Error(w, "websocket version 13 required", http.StatusUpgradeRequired)
		return
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	decoded, err := base64.StdEncoding.DecodeString(key)
	if err != nil || len(decoded) != 16 {
		http.Error(w, "invalid websocket key", http.StatusBadRequest)
		return
	}

	tcp, err := net.DialTimeout("tcp", b.target, 5*time.Second)
	if err != nil {
		http.Error(w, "game server unavailable", http.StatusBadGateway)
		return
	}
	defer tcp.Close()

	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "websocket upgrade unavailable", http.StatusInternalServerError)
		return
	}
	conn, rw, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	accept := websocketAccept(key)
	_, err = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n")
	if err != nil || rw.Flush() != nil {
		return
	}

	var writeMu sync.Mutex
	writeFrame := func(opcode byte, payload []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		if err := writeServerFrame(rw.Writer, opcode, payload); err != nil {
			return err
		}
		return rw.Flush()
	}
	closed := make(chan struct{})
	var closeOnce sync.Once
	closeConn := func() {
		closeOnce.Do(func() { close(closed); _ = conn.Close(); _ = tcp.Close() })
	}

	go func() {
		defer closeConn()
		buf := make([]byte, 16*1024)
		for {
			n, readErr := tcp.Read(buf)
			if n > 0 {
				if !utf8.Valid(buf[:n]) || writeFrame(0x1, buf[:n]) != nil {
					return
				}
			}
			if readErr != nil {
				return
			}
		}
	}()

	for {
		opcode, payload, readErr := readClientFrame(rw.Reader)
		if readErr != nil {
			break
		}
		switch opcode {
		case 0x1, 0x2:
			if _, err = tcp.Write(payload); err != nil {
				closeConn()
				return
			}
		case 0x8:
			_ = writeFrame(0x8, payload)
			closeConn()
			return
		case 0x9:
			if err = writeFrame(0xA, payload); err != nil {
				closeConn()
				return
			}
		case 0xA:
			continue
		default:
			_ = writeFrame(0x8, []byte{0x03, 0xea})
			closeConn()
			return
		}
		select {
		case <-closed:
			return
		default:
		}
	}
	closeConn()
}

func isWebSocketRequest(r *http.Request) bool {
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") && headerHasToken(r.Header.Values("Connection"), "upgrade")
}

func headerHasToken(values []string, token string) bool {
	for _, value := range values {
		for _, part := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func websocketAccept(key string) string {
	sum := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func readClientFrame(r *bufio.Reader) (byte, []byte, error) {
	var head [2]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return 0, nil, err
	}
	if head[0]&0x70 != 0 || head[0]&0x80 == 0 {
		return 0, nil, errors.New("fragmented or reserved websocket frame")
	}
	opcode := head[0] & 0x0f
	masked := head[1]&0x80 != 0
	if !masked {
		return 0, nil, errors.New("client frame must be masked")
	}
	length := uint64(head[1] & 0x7f)
	if length == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	} else if length == 127 {
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if length > maxFrameBytes {
		return 0, nil, errors.New("websocket frame too large")
	}
	if opcode >= 0x8 && length > 125 {
		return 0, nil, errors.New("websocket control frame too large")
	}
	var mask [4]byte
	if _, err := io.ReadFull(r, mask[:]); err != nil {
		return 0, nil, err
	}
	payload := make([]byte, int(length))
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	for i := range payload {
		payload[i] ^= mask[i&3]
	}
	return opcode, payload, nil
}

func writeServerFrame(w io.Writer, opcode byte, payload []byte) error {
	if len(payload) > maxFrameBytes {
		return errors.New("websocket payload too large")
	}
	var head [10]byte
	head[0] = 0x80 | opcode
	headerLen := 2
	switch {
	case len(payload) < 126:
		head[1] = byte(len(payload))
	case len(payload) <= 0xffff:
		head[1] = 126
		binary.BigEndian.PutUint16(head[2:4], uint16(len(payload)))
		headerLen = 4
	default:
		head[1] = 127
		binary.BigEndian.PutUint64(head[2:10], uint64(len(payload)))
		headerLen = 10
	}
	if _, err := w.Write(head[:headerLen]); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}

func parseOrigins(value string) map[string]struct{} {
	out := make(map[string]struct{})
	for _, origin := range strings.Split(value, ",") {
		origin = strings.TrimSpace(origin)
		if origin != "" {
			out[origin] = struct{}{}
		}
	}
	return out
}

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}
