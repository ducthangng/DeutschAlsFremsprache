import { useEffect, useMemo, useRef, useState } from "react";
import { api, saveBlob, type StudioRequest, type StudioVoice } from "../lib/api";
import { makeZip } from "../lib/zip";
import Spinner from "../components/Spinner";

const NARRATOR = "Người đọc";
const MAX_CHARS = 20000;
const PREFS_KEY = "studio.prefs";
const DRAFT_KEY = "studio.draft"; // single script of the first version
const DRAFTS_KEY = "studio.drafts";
/** A line of three or more dashes separates scripts pasted together. */
const SEPARATOR = /^\s*-{3,}\s*$/m;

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

/** A file-safe name: from the given name, else the first words of the script. */
function baseName(name: string, lines: Line[]) {
  const src = name.trim() || lines[0]?.text || "audio";
  const words = src
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\.mp3$/i, "")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .split(/\s+/)
    .slice(0, 8)
    .join("-")
    .toLowerCase();
  return words || "audio";
}

type Script = { id: string; name: string; text: string };
type Result = { key: string; url: string; blob: Blob; durationMs: number; costUsd: number };
type Status = { state: "queued" | "rendering" } | { state: "error"; message: string };

const newId = () => Math.random().toString(36).slice(2, 10);

function loadScripts(): Script[] {
  try {
    const many = localStorage.getItem(DRAFTS_KEY);
    if (many) {
      const xs = JSON.parse(many) as Script[];
      if (Array.isArray(xs) && xs.length) return xs;
    }
    const one = localStorage.getItem(DRAFT_KEY);
    if (one) return [{ id: newId(), name: "", text: JSON.parse(one).text ?? "" }];
  } catch {
    /* storage unavailable */
  }
  return [{ id: newId(), name: "", text: "" }];
}

/**
 * Audio studio: paste one or many scripts, choose a language and a voice per
 * speaker, and download MP3s rendered by Azure (48 kHz, 192 kbit/s) — several
 * at once as a .zip. Nothing is stored on the server.
 */
export default function AudioStudio() {
  const [voices, setVoices] = useState<StudioVoice[] | null>(null);
  const [price, setPrice] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [prefs, setPrefs] = useState(() =>
    load(PREFS_KEY, { locale: "de-DE", rate: 0, pauseMs: 400, speakers: true, cast: {} as Record<string, string> }),
  );
  const [scripts, setScripts] = useState<Script[]>(loadScripts);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [status, setStatus] = useState<Record<string, Status>>({});
  const [running, setRunning] = useState(false);
  const [sampling, setSampling] = useState<string | null>(null);
  const [error, setError] = useState("");
  const stop = useRef(false);
  const preview = useRef<HTMLAudioElement | null>(null);
  const urls = useRef<string[]>([]);

  useEffect(() => {
    api.studioVoices().then(
      (r) => {
        setVoices(r.voices);
        setPrice(r.usdPerMChars);
      },
      (e) => setLoadError(e instanceof Error ? e.message : "Không tải được danh sách giọng"),
    );
    return () => urls.current.forEach((u) => URL.revokeObjectURL(u));
  }, []);
  useEffect(() => store(PREFS_KEY, prefs), [prefs]);
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        localStorage.setItem(DRAFTS_KEY, JSON.stringify(scripts));
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        /* storage unavailable */
      }
    }, 500);
    return () => clearTimeout(t);
  }, [scripts]);

  const locales = useMemo(() => {
    const m = new Map<string, string>();
    for (const v of voices ?? []) if (!m.has(v.locale)) m.set(v.locale, v.localeName);
    return [...m].sort((a, b) => a[1].localeCompare(b[1]));
  }, [voices]);
  const localeVoices = useMemo(() => (voices ?? []).filter((v) => v.locale === prefs.locale), [voices, prefs.locale]);

  const parsed = useMemo(() => scripts.map((s) => ({ ...s, lines: parseScript(s.text, prefs.speakers) })), [scripts, prefs.speakers]);
  // Speakers of all scripts: one voice per name, shared by every script.
  const speakers = useMemo(() => [...new Set(parsed.flatMap((s) => s.lines.map((l) => l.speaker)))], [parsed]);
  const charsOf = (lines: Line[]) => lines.reduce((n, l) => n + l.text.length, 0);
  const totalChars = parsed.reduce((n, s) => n + charsOf(s.lines), 0);

  // Unique file names, in script order.
  const names = useMemo(() => {
    const used = new Map<string, number>();
    return parsed.map((s) => {
      const b = baseName(s.name, s.lines);
      const n = (used.get(b) ?? 0) + 1;
      used.set(b, n);
      return `${n > 1 ? `${b}-${n}` : b}.mp3`;
    });
  }, [parsed]);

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

  const requestFor = (lines: Line[]): StudioRequest => ({
    locale: prefs.locale,
    rate: prefs.rate,
    pauseMs: prefs.pauseMs,
    lines: lines.map((l) => ({ voice: voiceOf(l.speaker), text: l.text })),
  });
  // A result is current while the script, voices and settings are unchanged.
  const keyOf = (lines: Line[]) => JSON.stringify(requestFor(lines));
  const current = (s: (typeof parsed)[number]) => {
    const r = results[s.id];
    return r && r.key === keyOf(s.lines) ? r : null;
  };

  async function renderOne(s: (typeof parsed)[number]): Promise<Result | null> {
    const req = requestFor(s.lines);
    setStatus((st) => ({ ...st, [s.id]: { state: "rendering" } }));
    try {
      const res = await api.studioRender(req);
      const url = URL.createObjectURL(res.blob);
      urls.current.push(url);
      const r: Result = { key: JSON.stringify(req), url, blob: res.blob, durationMs: res.durationMs, costUsd: res.costUsd };
      setResults((rs) => ({ ...rs, [s.id]: r }));
      setStatus((st) => {
        const { [s.id]: _, ...rest } = st;
        return rest;
      });
      return r;
    } catch (e) {
      setStatus((st) => ({ ...st, [s.id]: { state: "error", message: e instanceof Error ? e.message : "Không tạo được audio" } }));
      return null;
    }
  }

  /** Renders the scripts not yet rendered (one after another), then downloads them all. */
  async function renderAll() {
    const todo = parsed.filter((s) => s.lines.length && charsOf(s.lines) <= MAX_CHARS);
    if (!todo.length) return;
    setRunning(true);
    setError("");
    stop.current = false;
    setStatus((st) => {
      const next = { ...st };
      for (const s of todo) if (!current(s)) next[s.id] = { state: "queued" };
      return next;
    });
    const done: { name: string; blob: Blob }[] = [];
    for (const s of todo) {
      if (stop.current) break;
      const r = current(s) ?? (await renderOne(s));
      if (r) done.push({ name: names[parsed.indexOf(s)], blob: r.blob });
    }
    setStatus((st) => Object.fromEntries(Object.entries(st).filter(([, v]) => v.state === "error")));
    setRunning(false);
    if (stop.current) return;
    if (done.length === 1) saveBlob(done[0].blob, done[0].name);
    else if (done.length > 1) saveBlob(await makeZip(done), `audio-${new Date().toISOString().slice(0, 10)}.zip`);
    if (done.length < todo.length) setError(`${todo.length - done.length} script chưa tạo được, xem lỗi ở từng script.`);
  }

  async function downloadAll() {
    const ready = parsed.flatMap((s, i) => {
      const r = current(s);
      return r ? [{ name: names[i], blob: r.blob }] : [];
    });
    if (ready.length === 1) saveBlob(ready[0].blob, ready[0].name);
    else if (ready.length > 1) saveBlob(await makeZip(ready), `audio-${new Date().toISOString().slice(0, 10)}.zip`);
  }

  /** Plays a short sample of a speaker's voice with their first line. */
  async function sample(speaker: string) {
    const line = parsed.flatMap((s) => s.lines).find((l) => l.speaker === speaker);
    if (!line) return;
    setSampling(speaker);
    setError("");
    try {
      const res = await api.studioRender({ ...requestFor([{ ...line, text: line.text.slice(0, 200) }]), pauseMs: 0 });
      preview.current?.pause();
      const url = URL.createObjectURL(res.blob);
      preview.current = new Audio(url);
      preview.current.onended = () => URL.revokeObjectURL(url);
      await preview.current.play().catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : "Không nghe thử được");
    } finally {
      setSampling(null);
    }
  }

  const update = (id: string, patch: Partial<Script>) => setScripts((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const addScript = () => setScripts((xs) => [...xs, { id: newId(), name: "", text: "" }]);
  const removeScript = (id: string) => setScripts((xs) => (xs.length > 1 ? xs.filter((x) => x.id !== id) : [{ id: newId(), name: "", text: "" }]));
  /** Turns one box with "---" lines into one script per part. */
  function split(id: string) {
    setScripts((xs) =>
      xs.flatMap((x) => {
        if (x.id !== id) return [x];
        const parts = x.text.split(SEPARATOR).map((t) => t.trim()).filter(Boolean);
        return parts.map((text, i) => ({ id: i === 0 ? x.id : newId(), name: i === 0 ? x.name : "", text }));
      }),
    );
  }

  const field = "rounded-lg border border-slate-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-indigo-500";
  const ready = parsed.filter((s) => s.lines.length);
  const readyDone = ready.filter((s) => current(s)).length;
  const anyTooLong = parsed.some((s) => charsOf(s.lines) > MAX_CHARS);

  return (
    <div className="px-4 pb-20 pt-10 sm:px-10">
      <section className="rounded-3xl bg-gradient-to-br from-[#2a1c43] via-[#15161f] to-[#0d0e12] p-8 ring-1 ring-white/5 sm:p-10">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-white/40">Tạo audio</p>
        <h1 className="mt-2 max-w-2xl text-3xl font-bold text-white sm:text-4xl">Biến script của bạn thành file nghe</h1>
        <p className="mt-3 max-w-2xl text-white/60">
          Dán một hoặc nhiều script, chọn ngôn ngữ và giọng cho từng người nói, rồi tải file MP3 về máy (nhiều file thì gom thành một .zip). Giọng neural của
          Microsoft Azure, chất lượng 48 kHz · 192 kbps. File không được lưu trên cloud.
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
              <p className="font-semibold text-slate-900">
                Script <span className="font-normal text-slate-500">· {scripts.length}</span>
              </p>
              <label className="flex items-center gap-2 text-sm text-slate-600">
                <input type="checkbox" checked={prefs.speakers} onChange={(e) => setPrefs((p) => ({ ...p, speakers: e.target.checked }))} />
                Nhận diện người nói (<code>Tên: lời thoại</code>)
              </label>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Mẹo: dán nhiều script vào một ô, ngăn cách bằng một dòng <code>---</code>, rồi bấm “Tách”.
            </p>

            <ol className="mt-3 space-y-4">
              {parsed.map((s, i) => {
                const chars = charsOf(s.lines);
                const parts = s.text.split(SEPARATOR).filter((t) => t.trim()).length;
                const r = current(s);
                const st = status[s.id];
                return (
                  <li key={s.id} className="rounded-2xl p-4 ring-1 ring-slate-200">
                    <div className="flex items-center gap-2">
                      <span className="shrink-0 text-sm font-semibold text-slate-400">{i + 1}.</span>
                      <input
                        value={s.name}
                        onChange={(e) => update(s.id, { name: e.target.value })}
                        placeholder={names[i]}
                        aria-label={`Tên file script ${i + 1}`}
                        className={`${field} min-w-0 flex-1 py-1.5`}
                      />
                      <button
                        onClick={() => removeScript(s.id)}
                        disabled={running}
                        className="shrink-0 rounded-lg px-2 py-1 text-sm text-slate-400 hover:bg-slate-100 hover:text-red-600 disabled:opacity-40"
                        aria-label={`Xoá script ${i + 1}`}
                      >
                        ✕
                      </button>
                    </div>
                    <textarea
                      value={s.text}
                      onChange={(e) => update(s.id, { text: e.target.value })}
                      rows={scripts.length > 1 ? 7 : 14}
                      spellCheck={false}
                      placeholder={"Lena: Hallo Jonas! Wie war dein Wochenende?\nJonas: Super, ich war in Berlin.\n---\nScript tiếp theo…"}
                      className={`${field} mt-2 w-full font-mono leading-relaxed`}
                    />
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                      <span className={chars > MAX_CHARS ? "text-red-600" : "text-slate-500"}>
                        {s.lines.length} dòng · {chars.toLocaleString()}/{MAX_CHARS.toLocaleString()} ký tự
                      </span>
                      {parts > 1 && (
                        <button onClick={() => split(s.id)} disabled={running} className="font-medium text-indigo-700 hover:underline disabled:opacity-40">
                          ✂ Tách thành {parts} script
                        </button>
                      )}
                      <span className="ml-auto">
                        {st?.state === "queued" && <span className="text-slate-500">Đang chờ…</span>}
                        {st?.state === "rendering" && (
                          <span className="inline-flex items-center gap-1 text-indigo-700">
                            <Spinner className="h-3 w-3" /> Đang tạo…
                          </span>
                        )}
                        {st?.state === "error" && <span className="text-red-600">{st.message}</span>}
                        {!st && r && <span className="text-emerald-700">✓ {fmtTime(r.durationMs)}</span>}
                        {!st && !r && results[s.id] && <span className="text-amber-700">Đã sửa sau khi tạo</span>}
                      </span>
                    </div>
                    {r && (
                      <div className="mt-2 flex items-center gap-2">
                        <audio controls src={r.url} className="h-9 min-w-0 flex-1" />
                        <button
                          onClick={() => saveBlob(r.blob, names[i])}
                          className="shrink-0 rounded-lg px-3 py-1.5 text-sm ring-1 ring-slate-300 hover:bg-slate-100"
                          title={`Tải ${names[i]}`}
                        >
                          ⬇
                        </button>
                      </div>
                    )}
                    {s.lines.length > 0 && (
                      <details className="mt-2">
                        <summary className="cursor-pointer text-xs text-slate-500">Xem cách chia script</summary>
                        <ol className="mt-1 max-h-56 space-y-1 overflow-y-auto text-sm">
                          {s.lines.slice(0, 200).map((l, j) => (
                            <li key={j} className="flex gap-2">
                              <span className="shrink-0 font-semibold text-indigo-700">{l.speaker}:</span>
                              <span className="text-slate-700">{l.text}</span>
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                  </li>
                );
              })}
            </ol>
            <button
              onClick={addScript}
              disabled={running}
              className="mt-4 w-full rounded-2xl border border-dashed border-slate-300 py-3 text-sm font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40"
            >
              ＋ Thêm script
            </button>
          </div>

          <aside className="space-y-5 lg:sticky lg:top-20 lg:self-start">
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
              {speakers.length > 0 && scripts.length > 1 && <p className="mt-1 text-xs text-slate-500">Cùng tên người nói thì cùng giọng ở mọi script.</p>}
              <ul className="mt-2 max-h-96 space-y-3 overflow-y-auto">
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
                        onClick={() => sample(sp)}
                        disabled={sampling !== null}
                        title="Nghe thử giọng này với câu đầu của người nói"
                        className="shrink-0 rounded-lg px-3 text-sm ring-1 ring-slate-300 hover:bg-slate-100 disabled:opacity-40"
                      >
                        {sampling === sp ? <Spinner className="h-4 w-4" /> : "▶"}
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

            <div>
              <p className="text-xs text-slate-500">
                {ready.length} script · {totalChars.toLocaleString()} ký tự
                {price > 0 && totalChars > 0 && ` · ước tính ~$${((totalChars / 1e6) * price).toFixed(4)}`}
                {readyDone > 0 && ` · đã tạo ${readyDone}/${ready.length}`}
              </p>
              {running ? (
                <button
                  onClick={() => (stop.current = true)}
                  className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-slate-700 px-5 py-3 font-semibold text-white hover:bg-slate-600"
                >
                  <Spinner className="h-4 w-4 border-white/30 border-t-white" /> Đang tạo… bấm để dừng
                </button>
              ) : (
                <button
                  onClick={renderAll}
                  disabled={ready.length === 0 || anyTooLong}
                  className="mt-2 w-full rounded-xl bg-indigo-600 px-5 py-3 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {ready.length > 1 ? `🎙 Tạo ${ready.length} audio & tải .zip` : "🎙 Tạo audio & tải về"}
                </button>
              )}
              {anyTooLong && <p className="mt-1 text-xs text-red-600">Có script dài quá {MAX_CHARS.toLocaleString()} ký tự: tách nó ra trước.</p>}
              {readyDone > 1 && !running && (
                <button onClick={downloadAll} className="mt-2 w-full rounded-lg px-3 py-2 text-sm font-medium ring-1 ring-slate-300 hover:bg-slate-100">
                  ⬇ Tải lại {readyDone} file đã tạo (.zip)
                </button>
              )}
              <p className="mt-2 text-xs text-slate-500">Script đã tạo và chưa sửa sẽ không bị tạo lại (không tốn thêm phí).</p>
              {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
