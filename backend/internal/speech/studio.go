package speech

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The audio studio renders a learner's own script with any Azure neural
// voice, in the best output format, and hands the file back without storing it.

// StudioFormat is Azure's highest-quality MP3 output.
const (
	StudioFormat  = "audio-48khz-192kbitrate-mono-mp3"
	studioBitrate = 192_000
)

// Voice is one Azure text-to-speech voice.
type Voice struct {
	ShortName    string   `json:"shortName"`
	DisplayName  string   `json:"displayName"`
	LocalName    string   `json:"localName"`
	Gender       string   `json:"gender"`
	Locale       string   `json:"locale"`
	LocaleName   string   `json:"localeName"`
	VoiceType    string   `json:"voiceType"`
	HD           bool     `json:"hd"`
	Multilingual bool     `json:"multilingual"`
	Styles       []string `json:"styles,omitempty"`
}

var voiceCache struct {
	sync.Mutex
	list []Voice
	at   time.Time
}

// Voices lists the region's neural voices (cached for a day), HD voices
// first within a language.
func (c *Client) Voices(ctx context.Context) ([]Voice, error) {
	voiceCache.Lock()
	defer voiceCache.Unlock()
	if voiceCache.list != nil && time.Since(voiceCache.at) < 24*time.Hour {
		return voiceCache.list, nil
	}
	u := fmt.Sprintf("https://%s.tts.speech.microsoft.com/cognitiveservices/voices/list", c.region)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Ocp-Apim-Subscription-Key", c.key)
	raw, err := c.do(req)
	if err != nil {
		return nil, err
	}
	var in []struct {
		ShortName, DisplayName, LocalName, Gender, Locale, LocaleName, VoiceType string
		StyleList                                                                []string
		SecondaryLocaleList                                                      []string
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, fmt.Errorf("decode azure voices: %w", err)
	}
	var out []Voice
	for _, v := range in {
		if v.VoiceType != "Neural" && v.VoiceType != "NeuralHD" {
			continue
		}
		out = append(out, Voice{ShortName: v.ShortName, DisplayName: v.DisplayName, LocalName: v.LocalName, Gender: v.Gender,
			Locale: v.Locale, LocaleName: v.LocaleName, VoiceType: v.VoiceType, Styles: v.StyleList,
			HD:           strings.Contains(v.ShortName, "DragonHD") || v.VoiceType == "NeuralHD",
			Multilingual: strings.Contains(v.ShortName, "Multilingual") || len(v.SecondaryLocaleList) > 0})
	}
	slices.SortStableFunc(out, func(a, b Voice) int {
		if c := strings.Compare(a.Locale, b.Locale); c != 0 {
			return c
		}
		if a.HD != b.HD {
			if a.HD {
				return -1
			}
			return 1
		}
		return strings.Compare(a.DisplayName, b.DisplayName)
	})
	voiceCache.list, voiceCache.at = out, time.Now()
	return out, nil
}

// StudioLine is one stretch of the script read by one voice.
type StudioLine struct {
	Voice string
	Text  string
}

// StudioOptions shape the whole recording.
type StudioOptions struct {
	Locale  string // xml:lang of the document
	Rate    int    // percent faster (+) or slower (-) than normal; 0 = natural
	PauseMs int    // silence after every line
}

// Azure takes at most 50 voice elements and about 10 minutes of audio per
// request, so a long script is rendered in parts and the MP3s are joined.
const (
	studioLinesPerPart = 40
	studioCharsPerPart = 4000
)

// studioParts groups the lines into SSML documents within Azure's limits.
func studioParts(lines []StudioLine, o StudioOptions) []string {
	var docs []string
	var b strings.Builder
	n, chars := 0, 0
	flush := func() {
		if n == 0 {
			return
		}
		b.WriteString(`</speak>`)
		docs = append(docs, b.String())
		b.Reset()
		n, chars = 0, 0
	}
	for _, l := range lines {
		if n > 0 && (n >= studioLinesPerPart || chars+len(l.Text) > studioCharsPerPart) {
			flush()
		}
		if n == 0 {
			fmt.Fprintf(&b, `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="%s">`, xmlAttr(o.Locale))
		}
		fmt.Fprintf(&b, `<voice name="%s">`, xmlAttr(l.Voice))
		if o.Rate != 0 {
			fmt.Fprintf(&b, `<prosody rate="%s%%">`, signed(o.Rate))
		}
		xml.EscapeText(&b, []byte(l.Text))
		if o.Rate != 0 {
			b.WriteString(`</prosody>`)
		}
		if o.PauseMs > 0 {
			fmt.Fprintf(&b, `<break time="%dms"/>`, o.PauseMs)
		}
		b.WriteString(`</voice>`)
		n++
		chars += len(l.Text)
	}
	flush()
	return docs
}

func signed(n int) string {
	if n > 0 {
		return "+" + strconv.Itoa(n)
	}
	return strconv.Itoa(n)
}

func xmlAttr(s string) string {
	var b strings.Builder
	xml.EscapeText(&b, []byte(s))
	return b.String()
}

// Studio renders the script as one high-quality MP3. Parts are rendered in
// order; MP3 frames of the same format can simply be joined.
func (c *Client) Studio(ctx context.Context, lines []StudioLine, o StudioOptions) (*Synthesis, error) {
	var mp3 []byte
	for i, doc := range studioParts(lines, o) {
		part, err := c.render(ctx, doc, StudioFormat)
		if err != nil {
			return nil, fmt.Errorf("part %d: %w", i+1, err)
		}
		mp3 = append(mp3, part...)
	}
	return &Synthesis{MP3: mp3, DurationMs: len(mp3) * 8 * 1000 / studioBitrate}, nil
}
