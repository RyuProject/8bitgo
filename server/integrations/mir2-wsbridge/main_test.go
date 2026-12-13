package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"testing"
)

func TestWebSocketAcceptVector(t *testing.T) {
	got := websocketAccept("dGhlIHNhbXBsZSBub25jZQ==")
	if got != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatalf("websocketAccept() = %q", got)
	}
}

func TestReadMaskedClientTextFrame(t *testing.T) {
	mask := [4]byte{1, 2, 3, 4}
	plain := []byte("hello")
	frame := []byte{0x81, 0x80 | byte(len(plain))}
	frame = append(frame, mask[:]...)
	for i, value := range plain {
		frame = append(frame, value^mask[i&3])
	}
	opcode, payload, err := readClientFrame(bufio.NewReader(bytes.NewReader(frame)))
	if err != nil || opcode != 1 || string(payload) != "hello" {
		t.Fatalf("readClientFrame() = opcode %d, payload %q, error %v", opcode, payload, err)
	}
}

func TestReadClientFrameRejectsUnmaskedAndOversizedFrames(t *testing.T) {
	if _, _, err := readClientFrame(bufio.NewReader(bytes.NewReader([]byte{0x81, 0x01, 'x'}))); err == nil {
		t.Fatal("expected unmasked frame to be rejected")
	}
	var ext [8]byte
	binary.BigEndian.PutUint64(ext[:], maxFrameBytes+1)
	frame := append([]byte{0x82, 0xff}, ext[:]...)
	frame = append(frame, 0, 0, 0, 0)
	if _, _, err := readClientFrame(bufio.NewReader(bytes.NewReader(frame))); err == nil {
		t.Fatal("expected oversized frame to be rejected")
	}
}

func TestWriteServerFrame(t *testing.T) {
	var out bytes.Buffer
	if err := writeServerFrame(&out, 1, []byte("ok")); err != nil {
		t.Fatal(err)
	}
	want := []byte{0x81, 2, 'o', 'k'}
	if !bytes.Equal(out.Bytes(), want) {
		t.Fatalf("frame = %v, want %v", out.Bytes(), want)
	}
}

func TestOriginList(t *testing.T) {
	origins := parseOrigins("https://mir2.8bitgo.com, https://preview.pages.dev")
	if _, ok := origins["https://mir2.8bitgo.com"]; !ok {
		t.Fatal("production origin missing")
	}
	if _, ok := origins["https://preview.pages.dev"]; !ok {
		t.Fatal("preview origin missing")
	}
}
