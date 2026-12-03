import { useEffect, useMemo, useRef, useState } from "react";
import { api, saveBlob, type StudioVoice } from "../lib/api";
import Spinner from "../components/Spinner";

const NARRATOR = "Người đọc";
const MAX_CHARS = 20000;
const PREFS_KEY = "studio.prefs";
const DRAFT_KEY = "studio.draft";

/** "Name: text" at the start of a line marks a speaker (names of up to 3 words). */
const SPEAKER_RE = /^\s*([\p{L}][\p{L}\p{M}\p{N}.'’-]*(?:\s[\p{L}\p{M}\p{N}.'’-]+){0,2})\s*:\s+(.+)$/u;

type Line = { speaker: string; text: string };

/** Splits the script into lines; with `speakers`, "Name: …" lines go to that speaker. */
export function parseScript(script: string, speakers: boolean): Line[] {
  const out: Line[] = [];
  for (const raw of script.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = speakers ? SPEAKER_RE.exec(line) : null;
    if (m && m[1].length <= 30) out.push({ speaker: m[1].trim(), text: m[2].trim() });
    else out.push({ speaker: NARRATOR, text: line });
  }
  return out;
}

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? { ...fallback, ...JSON.parse(v) } : fallback;
  } catch {
    return fallback;
  }
}
function store(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

const fmtTime = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.round((ms % 60000) / 1000)).padStart(2, "0")}`;

/** A file name from the first words of the script. */
function fileName(lines: Line[]) {
  const words = (lines[0]?.text ?? "audio")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 6)
    .join("-")
    .toLowerCase();
  return `${words || "audio"}.mp3`;
}

/**
 * Audio studio: paste a script, choose a language and a voice per speaker,
 * and download the MP3 rendered by Azure (48 kHz, 192 kbit/s). Nothing is
 * stored on the server.
 */
export default function AudioStudio() {
  const [voices, setVoices] = useState<StudioVoice[] | null>(null);
  const [price, setPrice] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [prefs, setPrefs] = useState(() =>
    load(PREFS_KEY, { locale: "de-DE", rate: 0, pauseMs: 400, speakers: true, cast: {} as Record<string, string> }),
  );
  const [script, setScript] = useState(() => load(DRAFT_KEY, { text: "" }).text);
  const [busy, setBusy] = useState<"all" | string | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ url: string; blob: Blob; name: string; durationMs: number; costUsd: number } | null>(null);
  const preview = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    api.studioVoices().then(
      (r) => {
        setVoices(r.voices);
        setPrice(r.usdPerMChars);
      },
      (e) => setLoadError(e instanceof Error ? e.message : "Không tải được danh sách giọng"),
    );
  }, []);
  useEffect(() => store(PREFS_KEY, prefs), [prefs]);
  useEffect(() => {
    const t = setTimeout(() => store(DRAFT_KEY, { text: script }), 500);
    return () => clearTimeout(t);
  }, [script]);
  useEffect(() => () => void (result && URL.revokeObjectURL(result.url)), [result]);

  const locales = useMemo(() => {
    const m = new Map<string, string>();
    for (const v of voices ?? []) if (!m.has(v.locale)) m.set(v.locale, v.localeName);
    return [...m].sort((a, b) => a[1].localeCompare(b[1]));
  }, [voices]);
  const localeVoices = useMemo(() => (voices ?? []).filter((v) => v.locale === prefs.locale), [voices, prefs.locale]);

  const lines = useMemo(() => parseScript(script, prefs.speakers), [script, prefs.speakers]);
  const speakers = useMemo(() => [...new Set(lines.map((l) => l.speaker))], [lines]);
  const chars = lines.reduce((n, l) => n + l.text.length, 0);

  /** The voice of a speaker: the one chosen, else HD voices first, alternating female/male. */
  function voiceOf(speaker: string): string {
    const chosen = prefs.cast[`${prefs.locale}|${speaker}`];
    if (chosen && localeVoices.some((v) => v.shortName === chosen)) return chosen;
    const i = speakers.indexOf(speaker);
    const gender = i % 2 === 0 ? "Female" : "Male";
    const same = localeVoices.filter((v) => v.gender === gender);
    const pool = same.length ? same : localeVoices;
    return pool[Math.floor(i / 2) % Math.max(pool.length, 1)]?.shortName ?? "";
  }
  const setVoice = (speaker: string, voice: string) => setPrefs((p) => ({ ...p, cast: { ...p.cast, [`${p.locale}|${speaker}`]: voice } }));

  async function render(only?: string) {
    const picked = only ? lines.filter((l) => l.speaker === only).slice(0, 2) : lines;
    if (!picked.length) return;
    setBusy(only ?? "all");
    setError("");
    try {
      const res = await api.studioRender({
        locale: prefs.locale,
        rate: prefs.rate,
        pauseMs: prefs.pauseMs,
        lines: picked.map((l) => ({ voice: voiceOf(l.speaker), text: only ? l.text.slice(0, 200) : l.text })),
      });
      if (only) {
        // Short sample of this speaker's voice: just play it.
        preview.current?.pause();
        const url = URL.createObjectURL(res.blob);
        preview.current = new Audio(url);
        preview.current.onended = () => URL.revokeObjectURL(url);
        await preview.current.play().catch(() => {});
        return;
      }
      const name = fileName(lines);
      setResult({ url: URL.createObjectURL(res.blob), blob: res.blob, name, durationMs: res.durationMs, costUsd: res.costUsd });
      saveBlob(res.blob, name);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Không tạo được audio");
    } finally {
      setBusy(null);
    }
  }

  const field = "rounded-lg border border-slate-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-indigo-500";
  const tooLong = chars > MAX_CHARS;

  return (
    <div className="px-4 pb-20 pt-10 sm:px-10">
      <section className="rounded-3xl bg-gradient-to-br from-[#2a1c43] via-[#15161f] to-[#0d0e12] p-8 ring-1 ring-white/5 sm:p-10">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-white/40">Tạo audio</p>
        <h1 className="mt-2 max-w-2xl text-3xl font-bold text-white sm:text-4xl">Biến script của bạn thành file nghe</h1>
        <p className="mt-3 max-w-2xl text-white/60">
          Dán script, chọn ngôn ngữ và giọng cho từng người nói, rồi tải file MP3 về máy. Giọng neural của Microsoft Azure, chất lượng 48 kHz · 192 kbps. File
          không được lưu trên cloud.
        </p>
      </section>

      {loadError && <p className="mt-6 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{loadError}</p>}
      {!voices && !loadError && (
        <div className="mt-8">
          <Spinner />
        </div>
      )}

      {voices && (
        <div className="mt-8 grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="studio-script" className="font-semibold text-slate-900">
                Script
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" checked={prefs.speakers} onChange={(e) => setPrefs((p) => ({ ...p, speakers: e.target.checked }))} />
                Nhận diện người nói (<code>Tên: lời thoại</code>)
              </label>
            </div>
            <textarea
              id="studio-script"
              value={script}
              onChange={(e) => setScript(e.target.value)}
              rows={16}
              spellCheck={false}
              placeholder={"Lena: Hallo Jonas! Wie war dein Wochenende?\nJonas: Super, ich war in Berlin.\n\nHoặc dán một đoạn văn, mỗi dòng là một câu đọc liền."}
              className={`${field} mt-2 w-full font-mono leading-relaxed`}
            />
            <p className={`mt-1 text-xs ${tooLong ? "text-red-600" : "text-slate-500"}`}>
              {lines.length} dòng · {chars.toLocaleString()}/{MAX_CHARS.toLocaleString()} ký tự
              {price > 0 && chars > 0 && ` · ước tính ~$${((chars / 1e6) * price).toFixed(4)}`}
            </p>

            {lines.length > 0 && (
              <details className="mt-4 rounded-xl ring-1 ring-slate-200">
                <summary className="cursor-pointer px-4 py-2 text-sm text-slate-600">Xem cách chia script ({lines.length} dòng)</summary>
                <ol className="max-h-72 space-y-1 overflow-y-auto px-4 pb-3 text-sm">
                  {lines.slice(0, 200).map((l, i) => (
                    <li key={i} className="flex gap-2">
                      <span className="shrink-0 font-semibold text-indigo-700">{l.speaker}:</span>
                      <span className="text-slate-700">{l.text}</span>
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </div>

          <aside className="space-y-5">
            <label className="block">
              <span className="text-sm font-semibold text-slate-900">Ngôn ngữ</span>
              <select value={prefs.locale} onChange={(e) => setPrefs((p) => ({ ...p, locale: e.target.value }))} className={`${field} mt-1 w-full`}>
                {locales.map(([code, name]) => (
                  <option key={code} value={code}>
                    {name} ({code})
                  </option>
                ))}
              </select>
            </label>

            <div>
              <p className="text-sm font-semibold text-slate-900">Giọng đọc</p>
              {speakers.length === 0 && <p className="mt-1 text-sm text-slate-500">Dán script để chọn giọng cho từng người nói.</p>}
              <ul className="mt-2 space-y-3">
                {speakers.map((sp) => (
                  <li key={sp}>
                    <p className="text-xs text-slate-500">{sp}</p>
                    <div className="mt-1 flex gap-2">
                      <select value={voiceOf(sp)} onChange={(e) => setVoice(sp, e.target.value)} className={`${field} min-w-0 flex-1`}>
                        {localeVoices.map((v) => (
                          <option key={v.shortName} value={v.shortName}>
                            {v.hd ? "★ HD · " : ""}
                            {v.localName || v.displayName} · {v.gender === "Female" ? "nữ" : v.gender === "Male" ? "nam" : "trung tính"}
                            {v.multilingual ? " · đa ngôn ngữ" : ""}
                          </option>
                        ))}
                      </select>
                      <button
                        onClick={() => render(sp)}
                        disabled={busy !== null}
                        title="Nghe thử giọng này với câu đầu của người nói"
                        className="shrink-0 rounded-lg px-3 text-sm ring-1 ring-slate-300 hover:bg-slate-100 disabled:opacity-40"
                      >
                        {busy === sp ? <Spinner className="h-4 w-4" /> : "▶"}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-slate-500">★ HD: giọng Dragon HD mới nhất của Azure, tự nhiên nhất (có thể đắt hơn).</p>
            </div>

            <label className="block">
              <span className="flex justify-between text-sm font-semibold text-slate-900">
                Tốc độ <span className="font-normal text-slate-500">{prefs.rate === 0 ? "tự nhiên" : `${prefs.rate > 0 ? "+" : ""}${prefs.rate}%`}</span>
              </span>
              <input
                type="range"
                min={-30}
                max={30}
                step={5}
                value={prefs.rate}
                onChange={(e) => setPrefs((p) => ({ ...p, rate: Number(e.target.value) }))}
                className="mt-2 w-full"
              />
            </label>
            <label className="block">
              <span className="flex justify-between text-sm font-semibold text-slate-900">
                Nghỉ giữa các dòng <span className="font-normal text-slate-500">{(prefs.pauseMs / 1000).toFixed(1)} giây</span>
              </span>
              <input
                type="range"
                min={0}
                max={2000}
                step={100}
                value={prefs.pauseMs}
                onChange={(e) => setPrefs((p) => ({ ...p, pauseMs: Number(e.target.value) }))}
                className="mt-2 w-full"
              />
            </label>

            <button
              onClick={() => render()}
              disabled={busy !== null || lines.length === 0 || tooLong}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-3 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {busy === "all" ? (
                <>
                  <Spinner className="h-4 w-4 border-white/30 border-t-white" /> Đang tạo audio…
                </>
              ) : (
                "🎙 Tạo audio & tải về"
              )}
            </button>
            {error && <p className="text-sm text-red-600">{error}</p>}

            {result && (
              <div className="rounded-xl bg-slate-100 p-4">
                <p className="text-sm text-slate-600">
                  ✓ Đã tạo {fmtTime(result.durationMs)} · ~${result.costUsd.toFixed(4)}
                </p>
                <audio controls src={result.url} className="mt-2 w-full" />
                <button
                  onClick={() => saveBlob(result.blob, result.name)}
                  className="mt-2 w-full rounded-lg bg-surface px-3 py-2 text-sm font-medium ring-1 ring-slate-300 hover:bg-slate-50"
                >
                  ⬇ Tải lại {result.name}
                </button>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
