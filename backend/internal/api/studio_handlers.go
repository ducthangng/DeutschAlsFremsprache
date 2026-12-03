package api

import (
	"log"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"deutschfremsprache/internal/auth"
	"deutschfremsprache/internal/speech"
	"deutschfremsprache/internal/store"
)

// Audio studio: the learner pastes a script, picks voices, and downloads an
// MP3 rendered by Azure. Nothing is stored except the usage record.

const (
	studioMaxChars = 20000
	studioMaxLines = 600
)

func (s *Server) studioVoices(w http.ResponseWriter, r *http.Request) {
	if !s.speech.Enabled() {
		writeError(w, http.StatusServiceUnavailable, "tạo audio cần AZURE_SPEECH_KEY và AZURE_SPEECH_REGION trên máy chủ")
		return
	}
	voices, err := s.speech.Voices(r.Context())
	if err != nil {
		log.Printf("azure voices: %v", err)
		writeError(w, http.StatusBadGateway, "không tải được danh sách giọng từ Azure")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"voices": voices, "format": speech.StudioFormat, "usdPerMChars": s.cfg.AzureTTSUSDPerMChars})
}

func (s *Server) studioRender(w http.ResponseWriter, r *http.Request) {
	if !s.speech.Enabled() {
		writeError(w, http.StatusServiceUnavailable, "tạo audio cần AZURE_SPEECH_KEY và AZURE_SPEECH_REGION trên máy chủ")
		return
	}
	var in struct {
		Locale  string `json:"locale"`
		Rate    int    `json:"rate"`
		PauseMs int    `json:"pauseMs"`
		Lines   []struct {
			Voice string `json:"voice"`
			Text  string `json:"text"`
		} `json:"lines"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	ctx := r.Context()
	voices, err := s.speech.Voices(ctx)
	if err != nil {
		log.Printf("azure voices: %v", err)
		writeError(w, http.StatusBadGateway, "không tải được danh sách giọng từ Azure")
		return
	}
	known := map[string]bool{}
	for _, v := range voices {
		known[v.ShortName] = true
	}
	var lines []speech.StudioLine
	chars := 0
	for _, l := range in.Lines {
		t := strings.TrimSpace(l.Text)
		if t == "" {
			continue
		}
		if !known[l.Voice] {
			writeError(w, http.StatusBadRequest, "giọng không tồn tại: "+l.Voice)
			return
		}
		chars += utf8.RuneCountInString(t)
		lines = append(lines, speech.StudioLine{Voice: l.Voice, Text: t})
	}
	switch {
	case len(lines) == 0:
		writeError(w, http.StatusBadRequest, "script trống")
		return
	case len(lines) > studioMaxLines || chars > studioMaxChars:
		writeError(w, http.StatusBadRequest, "script quá dài (tối đa "+strconv.Itoa(studioMaxChars)+" ký tự)")
		return
	case in.Rate < -50 || in.Rate > 50 || in.PauseMs < 0 || in.PauseMs > 5000:
		writeError(w, http.StatusBadRequest, "tốc độ hoặc khoảng nghỉ không hợp lệ")
		return
	}
	if in.Locale == "" {
		in.Locale = "de-DE"
	}
	syn, err := s.speech.Studio(ctx, lines, speech.StudioOptions{Locale: in.Locale, Rate: in.Rate, PauseMs: in.PauseMs})
	if err != nil {
		log.Printf("studio tts: %v", err)
		writeError(w, http.StatusBadGateway, "Azure không tạo được audio: "+shortErr(err))
		return
	}
	cost := float64(chars) / 1e6 * s.cfg.AzureTTSUSDPerMChars
	if _, err := s.store.LogAIUsage(ctx, store.AIUsage{UserID: auth.UserID(ctx), Kind: "tts", Model: "azure-studio",
		Chars: chars, AudioMs: syn.DurationMs, CostUSD: cost}); err != nil {
		log.Printf("log studio tts: %v", err)
	}
	w.Header().Set("Content-Type", "audio/mpeg")
	w.Header().Set("Content-Length", strconv.Itoa(len(syn.MP3)))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Duration-Ms", strconv.Itoa(syn.DurationMs))
	w.Header().Set("X-Cost-Usd", strconv.FormatFloat(cost, 'f', 6, 64))
	w.Write(syn.MP3)
}

// shortErr keeps Azure's message readable in the UI.
func shortErr(err error) string {
	m := err.Error()
	if len(m) > 200 {
		m = m[:200] + "…"
	}
	return m
}
