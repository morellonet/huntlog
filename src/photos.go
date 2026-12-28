package main

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"image"
	"image/jpeg"
	_ "image/png"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const maxUpload = 30 << 20

// photoSizes are the stored renditions, largest first; each is scaled from
// the one before. The app picks the smallest that's sharp where it's shown:
// small for lists, screen/medium for the entry page (by the phone's pixel
// density), full only when tapped. Missing renditions are made at start-up.
var photoSizes = []struct {
	name, suffix  string
	edge, quality int
	fallback      string // served if this rendition is missing (older uploads, before a backfill)
}{
	{"full", "", 2048, 82, ""},
	{"medium", "_m", 1280, 78, "full"},
	{"screen", "_w", 960, 76, "medium"}, // most phones' entry page (added 2026-10-21)
	{"thumb", "_t", 640, 74, "full"},
	{"small", "_s", 320, 72, "thumb"},
}

var photoIDRe = regexp.MustCompile(`^[a-f0-9]{20}$`)

func photoPath(dataDir, id, size string) string {
	for _, ps := range photoSizes {
		if ps.name == size {
			return filepath.Join(dataDir, "photos", id[:2], id+ps.suffix+".jpg")
		}
	}
	return ""
}

func removePhotoFiles(dataDir, id string) {
	if !photoIDRe.MatchString(id) {
		return
	}
	for _, ps := range photoSizes {
		os.Remove(photoPath(dataDir, id, ps.name))
	}
}

// writePhotoSizes encodes every rendition of full (already ≤2048 px), or with
// onlyMissing just those not on disk yet.
func writePhotoSizes(dataDir, id string, full image.Image, onlyMissing bool) error {
	img := full
	for _, ps := range photoSizes {
		img = fit(img, ps.edge)
		path := photoPath(dataDir, id, ps.name)
		if onlyMissing {
			if _, err := os.Stat(path); err == nil {
				continue
			}
		}
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: ps.quality}); err != nil {
			return err
		}
		if err := writeFileAtomic(path, buf.Bytes()); err != nil {
			return err
		}
	}
	return nil
}

// fit scales src down (never up) so its longer edge is at most edge.
func fit(src image.Image, edge int) image.Image {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= edge && h <= edge {
		return src
	}
	if w >= h {
		h, w = max(1, h*edge/w), edge
	} else {
		w, h = max(1, w*edge/h), edge
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.CatmullRom.Scale(dst, dst.Bounds(), src, b, draw.Src, nil)
	return dst
}

// storePhoto re-encodes an image as JPEG renditions up to 2048 px. Re-
// encoding drops all metadata (EXIF, GPS), so stored photos never leak it.
func storePhoto(ctx context.Context, db *sql.DB, dataDir string, src image.Image, takenAt, user, clientID string) (*PhotoRef, error) {
	full := fit(src, photoSizes[0].edge)
	id := randHex(10)
	if err := os.MkdirAll(filepath.Dir(photoPath(dataDir, id, "full")), 0o755); err != nil {
		return nil, err
	}
	if err := writePhotoSizes(dataDir, id, full, false); err != nil {
		removePhotoFiles(dataDir, id)
		return nil, err
	}
	b := full.Bounds()
	ref := &PhotoRef{ID: id, Width: b.Dx(), Height: b.Dy()}
	var cid *string
	if clientID != "" {
		cid = &clientID
	}
	_, err := db.ExecContext(ctx, "INSERT INTO photos (id, width, height, taken_at, client_id, created_by, created_at) VALUES (?,?,?,?,?,?,?)",
		id, ref.Width, ref.Height, takenAt, cid, user, nowUTC())
	if err != nil {
		removePhotoFiles(dataDir, id)
		if existing := photoByClientID(ctx, db, clientID); existing != nil {
			return existing, nil // the same upload arrived twice at once
		}
		return nil, err
	}
	return ref, nil
}

// backfillPhotoSizes creates renditions added after a photo was uploaded
// (e.g. small and medium for photos stored before they existed).
func (s *server) backfillPhotoSizes(ctx context.Context) {
	ids, err := queryColumn[string](ctx, s.db, "SELECT id FROM photos")
	if err != nil {
		log.Printf("photos: backfill: %v", err)
		return
	}
	n := 0
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		missing := false
		for _, ps := range photoSizes[1:] {
			if _, err := os.Stat(photoPath(s.cfg.DataDir, id, ps.name)); err != nil {
				missing = true
			}
		}
		if !missing {
			continue
		}
		f, err := os.Open(photoPath(s.cfg.DataDir, id, "full"))
		if err != nil {
			continue
		}
		img, err := jpeg.Decode(f)
		f.Close()
		if err != nil {
			log.Printf("photos: backfill %s: %v", id, err)
			continue
		}
		if err := writePhotoSizes(s.cfg.DataDir, id, img, true); err != nil {
			log.Printf("photos: backfill %s: %v", id, err)
			continue
		}
		n++
	}
	if n > 0 {
		log.Printf("photos: added missing sizes for %d photo(s)", n)
	}
}

func photoByClientID(ctx context.Context, db *sql.DB, clientID string) *PhotoRef {
	if clientID == "" {
		return nil
	}
	var p PhotoRef
	if db.QueryRowContext(ctx, "SELECT id, width, height FROM photos WHERE client_id = ?", clientID).Scan(&p.ID, &p.Width, &p.Height) != nil {
		return nil
	}
	return &p
}

func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (s *server) handleUpload(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxUpload)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		writeErr(w, http.StatusRequestEntityTooLarge, "That photo is too large (30 MB at most).")
		return
	}
	defer r.MultipartForm.RemoveAll()
	f, _, err := r.FormFile("photo")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "No photo in the upload.")
		return
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "Upload interrupted.")
		return
	}
	clientID := r.FormValue("clientId")
	if clientID != "" && !clientIDRe.MatchString(clientID) {
		writeErr(w, http.StatusBadRequest, "Bad client ID.")
		return
	}
	if existing := photoByClientID(r.Context(), s.db, clientID); existing != nil {
		writeJSON(w, existing) // a retry of an upload that already arrived
		return
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		writeErr(w, http.StatusUnsupportedMediaType,
			"This photo format can't be read. On iPhone, set Settings → Camera → Formats → Most Compatible, or share the photo as JPEG.")
		return
	}
	ref, err := storePhoto(r.Context(), s.db, s.cfg.DataDir, img, clean(r.FormValue("takenAt"), 20), principalFrom(r).Name, clientID)
	if err != nil {
		serverErr(w, err)
		return
	}
	details := map[string]any{"width": ref.Width, "height": ref.Height}
	if clientID != "" {
		details["clientId"] = clientID
	}
	s.audit.LogRequest(r, AuditEvent{
		Category: "photo",
		Action:   "photo.upload",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "photo", ID: ref.ID, Label: ref.ID},
		Summary:  fmt.Sprintf("Uploaded photo %s (%dx%d)", ref.ID, ref.Width, ref.Height),
		Details:  details,
	})
	w.WriteHeader(http.StatusCreated)
	writeJSON(w, ref)
}

func (s *server) handlePhoto(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !photoIDRe.MatchString(id) {
		http.NotFound(w, r)
		return
	}
	size := r.PathValue("size")
	f, err := os.Open(photoPath(s.cfg.DataDir, id, size))
	for err != nil {
		fb := ""
		for _, ps := range photoSizes {
			if ps.name == size {
				fb = ps.fallback
			}
		}
		if fb == "" {
			http.NotFound(w, r)
			return
		}
		size = fb
		f, err = os.Open(photoPath(s.cfg.DataDir, id, size))
	}
	defer f.Close()
	fi, _ := f.Stat()
	// Photo ids are random and their bytes never change.
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("Content-Type", "image/jpeg")
	http.ServeContent(w, r, "", fi.ModTime(), f)
}

// sweepOrphanPhotos deletes uploads never attached to an entry within a week
// (an abandoned form). A week, not a day: a phone's outbox may upload photos
// and then lose signal before the entry itself gets through.
func (s *server) sweepOrphanPhotos(ctx context.Context) {
	cut := time.Now().Add(-7 * 24 * time.Hour).UTC().Format(time.RFC3339)
	ids, err := queryColumn[string](ctx, s.db, "SELECT id FROM photos WHERE hunt_id IS NULL AND created_at < ?", cut)
	if err != nil {
		log.Printf("photos: %v", err)
		return
	}
	for _, id := range ids {
		if _, err := s.db.ExecContext(ctx, "DELETE FROM photos WHERE id=? AND hunt_id IS NULL", id); err == nil {
			removePhotoFiles(s.cfg.DataDir, id)
		}
	}
	if len(ids) > 0 {
		log.Printf("photos: removed %d abandoned upload(s)", len(ids))
	}
}

// handlePhotoUpgrade replaces a photo with a larger copy of the same picture.
// On a weak signal the phone uploads a 1280 px copy first and sends the full
// one later; the photo keeps its ID and every rendition is made again. A copy
// no larger than what's stored (e.g. a retry) changes nothing.
func (s *server) handlePhotoUpgrade(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !photoIDRe.MatchString(id) {
		writeErr(w, http.StatusBadRequest, "Bad photo ID.")
		return
	}
	var cw, ch int
	if err := s.db.QueryRowContext(r.Context(), "SELECT width, height FROM photos WHERE id = ?", id).Scan(&cw, &ch); err != nil {
		writeErr(w, http.StatusNotFound, "That photo doesn't exist.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxUpload)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		writeErr(w, http.StatusRequestEntityTooLarge, "That photo is too large (30 MB at most).")
		return
	}
	defer r.MultipartForm.RemoveAll()
	f, _, err := r.FormFile("photo")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "No photo in the upload.")
		return
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	if err != nil {
		writeErr(w, http.StatusUnsupportedMediaType, "This photo format can't be read.")
		return
	}
	full := fit(img, photoSizes[0].edge)
	b := full.Bounds()
	if max(b.Dx(), b.Dy()) <= max(cw, ch) {
		writeJSON(w, &PhotoRef{ID: id, Width: cw, Height: ch})
		return
	}
	if was, now := float64(cw)/float64(ch), float64(b.Dx())/float64(b.Dy()); math.Abs(now-was) > 0.02*was {
		writeErr(w, http.StatusUnprocessableEntity, "That isn't the same picture (its proportions differ).")
		return
	}
	if err := writePhotoSizes(s.cfg.DataDir, id, full, false); err != nil {
		log.Printf("photos: upgrade %s: %v", id, err)
		writeErr(w, http.StatusInternalServerError, "Couldn't store the photo.")
		return
	}
	if _, err := s.db.ExecContext(r.Context(), "UPDATE photos SET width = ?, height = ? WHERE id = ?", b.Dx(), b.Dy(), id); err != nil {
		writeErr(w, http.StatusInternalServerError, "Couldn't store the photo.")
		return
	}
	s.dataGen.Add(1) // the entry's photo sizes changed
	log.Printf("photos: %s upgraded %s from %dx%d to %dx%d", principalFrom(r).Name, id, cw, ch, b.Dx(), b.Dy())
	s.audit.LogRequest(r, AuditEvent{
		Category: "photo",
		Action:   "photo.upgrade",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "photo", ID: id, Label: id},
		Summary:  fmt.Sprintf("Upgraded photo %s from %dx%d to %dx%d", id, cw, ch, b.Dx(), b.Dy()),
		Details:  map[string]any{"before": map[string]int{"width": cw, "height": ch}, "after": map[string]int{"width": b.Dx(), "height": b.Dy()}},
	})
	writeJSON(w, &PhotoRef{ID: id, Width: b.Dx(), Height: b.Dy()})
}
