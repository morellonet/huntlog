package main

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"testing"
)

func jpegOf(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y += 8 {
		for x := 0; x < w; x += 8 {
			img.Set(x, y, color.RGBA{uint8(x), uint8(y), 90, 255})
		}
	}
	var b bytes.Buffer
	jpeg.Encode(&b, img, &jpeg.Options{Quality: 80})
	return b.Bytes()
}

func upgradeReq(t *testing.T, s *server, id string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("photo", "p.jpg")
	fw.Write(data)
	mw.Close()
	r := httptest.NewRequest("POST", "/api/photos/"+id+"/full", &body)
	r.Header.Set("Content-Type", mw.FormDataContentType())
	r.SetPathValue("id", id)
	r = r.WithContext(context.WithValue(r.Context(), principalKey, &Principal{Name: "alice", Role: "rw"}))
	w := httptest.NewRecorder()
	s.handlePhotoUpgrade(w, r)
	return w
}

func TestPhotoUpgrade(t *testing.T) {
	s := testDB(t)
	s.cfg.DataDir = t.TempDir()
	small, _, _ := image.Decode(bytes.NewReader(jpegOf(t, 1280, 960)))
	ref, err := storePhoto(context.Background(), s.db, s.cfg.DataDir, small, "", "alice", "")
	if err != nil {
		t.Fatal(err)
	}
	if w := upgradeReq(t, s, ref.ID, jpegOf(t, 3000, 2250)); w.Code != 200 {
		t.Fatalf("upgrade: %d %s", w.Code, w.Body)
	}
	var wd, ht int
	s.db.QueryRow("SELECT width, height FROM photos WHERE id=?", ref.ID).Scan(&wd, &ht)
	if wd != 2048 || ht != 1536 {
		t.Fatalf("stored size %dx%d, want 2048x1536", wd, ht)
	}
	f, _ := os.Open(photoPath(s.cfg.DataDir, ref.ID, "full"))
	cfg, _ := jpeg.DecodeConfig(f)
	f.Close()
	if cfg.Width != 2048 {
		t.Fatalf("full file is %d wide", cfg.Width)
	}
	if _, err := os.Stat(photoPath(s.cfg.DataDir, ref.ID, "screen")); err != nil {
		t.Fatal("screen rendition missing")
	}
	if w := upgradeReq(t, s, ref.ID, jpegOf(t, 2048, 1536)); w.Code != 200 { // retry: nothing to gain, no change
		t.Fatalf("retry: %d", w.Code)
	}
	if w := upgradeReq(t, s, ref.ID, jpegOf(t, 3000, 3000)); w.Code != 200 { // fits to 2048x2048: no longer edge than stored, so no change
		t.Fatalf("same edge: %d", w.Code)
	}
	other, _, _ := image.Decode(bytes.NewReader(jpegOf(t, 1000, 1000)))
	ref2, _ := storePhoto(context.Background(), s.db, s.cfg.DataDir, other, "", "alice", "")
	if w := upgradeReq(t, s, ref2.ID, jpegOf(t, 2000, 1500)); w.Code != 422 {
		t.Fatalf("different proportions: %d, want 422", w.Code)
	}
	if w := upgradeReq(t, s, "0123456789abcdef0123", jpegOf(t, 100, 100)); w.Code != 404 {
		t.Fatalf("unknown photo: %d, want 404", w.Code)
	}
}
