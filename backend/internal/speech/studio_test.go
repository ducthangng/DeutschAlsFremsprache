package speech

import (
	"strings"
	"testing"
)

func TestStudioParts(t *testing.T) {
	var lines []StudioLine
	for i := range 90 {
		v := "de-DE-KatjaNeural"
		if i%2 == 1 {
			v = "de-DE-Seraphina:DragonHDLatestNeural"
		}
		lines = append(lines, StudioLine{Voice: v, Text: "Hallo <Welt> & \"du\"."})
	}
	docs := studioParts(lines, StudioOptions{Locale: "de-DE", Rate: -10, PauseMs: 400})
	if len(docs) != 3 { // 40 + 40 + 10 voice elements
		t.Fatalf("parts: %d", len(docs))
	}
	d := docs[0]
	for _, want := range []string{`xml:lang="de-DE"`, `<voice name="de-DE-Seraphina:DragonHDLatestNeural">`, `<prosody rate="-10%">`,
		`Hallo &lt;Welt&gt; &amp; &#34;du&#34;.`, `<break time="400ms"/>`} {
		if !strings.Contains(d, want) {
			t.Errorf("missing %s in %s", want, d[:300])
		}
	}
	if strings.Count(docs[2], "<voice ") != 10 || !strings.HasSuffix(docs[2], "</speak>") {
		t.Errorf("last part: %s", docs[2])
	}
	// Natural speed: no prosody element at all (HD voices ignore most of it).
	if d := studioParts(lines[:1], StudioOptions{Locale: "en-US"})[0]; strings.Contains(d, "prosody") || strings.Contains(d, "break") {
		t.Errorf("plain: %s", d)
	}
	// A long script is split by length too.
	long := []StudioLine{{"v", strings.Repeat("a", 3000)}, {"v", strings.Repeat("b", 3000)}}
	if n := len(studioParts(long, StudioOptions{})); n != 2 {
		t.Errorf("long parts: %d", n)
	}
}
