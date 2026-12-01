import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState } from "react";
import { downloadResult, fixJob, getJob, startJob } from "@/lib/porter.functions";
import { SOURCE_VERSIONS, type JobStage } from "@/lib/porter-types";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Mod Porter — перенос модов Fabric на новые версии Minecraft" },
      { name: "description", content: "Загрузи .jar мода Fabric 1.21.x, и ИИ перенесёт его на новую версию Minecraft и соберёт заново." },
      { property: "og:title", content: "Mod Porter" },
      { property: "og:description", content: "Автоматический перенос модов Fabric на новые версии Minecraft." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Index,
});

const STAGES: { key: JobStage[]; label: string }[] = [
  { key: ["queued", "preparing"], label: "Подготовка" },
  { key: ["remapping"], label: "Ремап" },
  { key: ["decompiling"], label: "Декомпиляция" },
  { key: ["building", "build_failed", "fixing"], label: "Сборка и исправления" },
  { key: ["success"], label: "Готово" },
];

function readB64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

function saveB64(b64: string, name: string) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes]));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function Index() {
  const [file, setFile] = useState<File | null>(null);
  const [src, setSrc] = useState<string>("1.21.11");
  const [tgt, setTgt] = useState("26.3");
  const [jobId, setJobId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const start = useServerFn(startJob);
  const poll = useServerFn(getJob);
  const fix = useServerFn(fixJob);
  const download = useServerFn(downloadResult);

  useEffect(() => {
    const saved = localStorage.getItem("porter-job");
    if (saved) setJobId(saved);
  }, []);

  const startM = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("Выбери файл мода");
      if (!file.name.endsWith(".jar")) throw new Error("Нужен файл .jar");
      if (file.size > 25 * 1024 * 1024) throw new Error("Файл больше 25 МБ");
      const fileB64 = await readB64(file);
      return start({ data: { fileB64, fileName: file.name, src: src as (typeof SOURCE_VERSIONS)[number], tgt: tgt.trim() } });
    },
    onSuccess: (r) => {
      setJobId(r.jobId);
      localStorage.setItem("porter-job", r.jobId);
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "Не удалось запустить"),
  });

  const job = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => poll({ data: { jobId: jobId! } }),
    enabled: !!jobId,
    refetchInterval: (q) => {
      const s = q.state.data?.status.stage;
      return s === "success" || s === "error" ? false : 8000;
    },
  });

  const fixM = useMutation({ mutationFn: (id: string) => fix({ data: { jobId: id } }), onSettled: () => job.refetch() });
  const fixingFor = useRef<string>("");
  const status = job.data?.status;
  const max = job.data?.maxAttempts ?? 8;
  const outOfAttempts = status?.stage === "build_failed" && status.attempt >= max;

  useEffect(() => {
    if (!jobId || !status || status.stage !== "build_failed" || status.attempt >= max) return;
    const key = `${jobId}:${status.attempt}`;
    if (fixingFor.current === key) return;
    fixingFor.current = key;
    fixM.mutate(jobId);
  }, [jobId, status, max, fixM]);

  const dlM = useMutation({
    mutationFn: async (kind: "jar" | "source") => {
      const r = await download({ data: { jobId: jobId!, kind } });
      const base = (status?.modName ?? "mod").replace(/[^\w.-]+/g, "_");
      saveB64(r.b64, kind === "jar" ? `${base}-${status?.tgt}.jar` : `${base}-${status?.tgt}-source.zip`);
    },
  });

  const reset = () => {
    setJobId(null);
    localStorage.removeItem("porter-job");
    setFile(null);
    fixingFor.current = "";
  };

  const activeIdx = status ? STAGES.findIndex((s) => s.key.includes(status.stage)) : -1;

  return (
    <main className="min-h-screen bg-background px-4 py-12 font-mono text-foreground">
      <div className="mx-auto max-w-3xl">
        <header className="mb-10">
          <p className="mb-3 font-pixel text-xs text-accent">FABRIC · 1.21.x → NEW</p>
          <h1 className="font-pixel text-2xl leading-relaxed text-primary sm:text-3xl">Mod Porter</h1>
          <p className="mt-4 max-w-xl text-sm text-muted-foreground">
            Загрузи .jar мода Fabric. Его декомпилируют, ИИ перепишет код под новую версию Minecraft и будет
            исправлять ошибки, пока мод не соберётся. Сборка идёт в твоём GitHub.
          </p>
        </header>

        {!jobId ? (
          <section className="border-2 border-border bg-card p-6 shadow-block">
            <label
              className="flex cursor-pointer flex-col items-center justify-center gap-2 border-2 border-dashed border-border bg-muted px-4 py-10 text-center transition-colors hover:border-primary"
            >
              <span className="font-pixel text-xs text-primary">{file ? file.name : "Выбрать .jar"}</span>
              <span className="text-xs text-muted-foreground">
                {file ? `${(file.size / 1024).toFixed(0)} КБ` : "до 25 МБ"}
              </span>
              <input
                type="file"
                accept=".jar"
                aria-label="Файл мода"
                className="sr-only"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setFormError(null);
                }}
              />
            </label>

            <div className="mt-6 grid gap-4 sm:grid-cols-2">
              <label className="text-sm">
                <span className="mb-2 block text-muted-foreground">Версия мода сейчас</span>
                <select
                  value={src}
                  onChange={(e) => setSrc(e.target.value)}
                  className="w-full border-2 border-input bg-background px-3 py-2"
                >
                  {SOURCE_VERSIONS.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm">
                <span className="mb-2 block text-muted-foreground">Перенести на версию</span>
                <input
                  value={tgt}
                  onChange={(e) => setTgt(e.target.value)}
                  className="w-full border-2 border-input bg-background px-3 py-2"
                />
              </label>
            </div>

            {formError && <p className="mt-4 text-sm text-destructive">{formError}</p>}

            <button
              disabled={startM.isPending}
              onClick={() => {
                setFormError(null);
                startM.mutate();
              }}
              className="mt-6 w-full bg-primary px-4 py-4 font-pixel text-xs text-primary-foreground shadow-block transition-transform active:translate-x-1 active:translate-y-1 active:shadow-none disabled:opacity-60"
            >
              {startM.isPending ? "Загружаю..." : "Перенести мод"}
            </button>
          </section>
        ) : (
          <section className="border-2 border-border bg-card p-6 shadow-block">
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
              <div className="min-w-0">
                <h2 className="truncate font-pixel text-sm text-primary">
                  {status?.modName ?? status?.fileName ?? "Мод"}
                </h2>
                <p className="mt-2 text-xs text-muted-foreground">
                  {status ? `${status.src} → ${status.tgt}` : "Загрузка..."}
                  {status && status.attempt > 0 && ` · попытка ${status.attempt} из ${max}`}
                </p>
              </div>
              <button onClick={reset} className="shrink-0 border-2 border-border px-3 py-2 text-xs hover:border-primary">
                Новый мод
              </button>
            </div>

            <ol className="mt-6 grid grid-cols-5 gap-1">
              {STAGES.map((s, i) => (
                <li key={s.label} className="text-center">
                  <div
                    className={`h-3 border-2 border-border ${
                      status?.stage === "success" || i < activeIdx
                        ? "bg-primary"
                        : i === activeIdx
                          ? "animate-pulse bg-accent"
                          : "bg-muted"
                    }`}
                  />
                  <span className="mt-2 block text-[10px] text-muted-foreground">{s.label}</span>
                </li>
              ))}
            </ol>

            {job.error && <p className="mt-4 text-sm text-destructive">Не удалось получить статус: {job.error.message}</p>}

            {status?.stage === "error" && (
              <div className="mt-6 border-2 border-destructive p-4 text-sm">
                <p className="font-semibold text-destructive">Перенос остановился</p>
                <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap text-xs">{status.message}</pre>
              </div>
            )}

            {outOfAttempts && (
              <div className="mt-6 border-2 border-accent p-4 text-sm">
                Ошибки остались после {max} попыток. Скачай исходный код: в нём то, что удалось перенести, и его можно
                доделать вручную.
              </div>
            )}

            {status?.stage === "success" && (
              <p className="mt-6 border-2 border-primary p-4 text-sm">
                Мод собрался! Проверь его в игре: часть ошибок (например, в mixin) видна только при запуске.
              </p>
            )}

            <div className="mt-6 flex flex-wrap gap-3">
              {status?.stage === "success" && (
                <button
                  onClick={() => dlM.mutate("jar")}
                  disabled={dlM.isPending}
                  className="bg-primary px-4 py-3 font-pixel text-[10px] text-primary-foreground shadow-block"
                >
                  Скачать .jar
                </button>
              )}
              {status && ["success", "error", "build_failed"].includes(status.stage) && (
                <button
                  onClick={() => dlM.mutate("source")}
                  disabled={dlM.isPending}
                  className="border-2 border-border px-4 py-3 font-pixel text-[10px] hover:border-primary"
                >
                  Исходный код .zip
                </button>
              )}
              {job.data?.runUrl && (
                <a
                  href={job.data.runUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="px-2 py-3 text-xs text-accent underline"
                >
                  Сборка в GitHub
                </a>
              )}
            </div>
            {dlM.error && <p className="mt-2 text-sm text-destructive">{dlM.error.message}</p>}

            {status?.errors && status.errors.length > 0 && status.stage !== "success" && (
              <details className="mt-6 text-xs">
                <summary className="cursor-pointer text-muted-foreground">
                  Ошибки сборки ({status.errorCount ?? status.errors.length})
                </summary>
                <ul className="mt-2 max-h-60 space-y-1 overflow-auto">
                  {status.errors.map((e, i) => (
                    <li key={i} className="break-all">
                      <span className="text-accent">{e.file.replace("project/src/main/java/", "")}:{e.line}</span> {e.message}
                    </li>
                  ))}
                </ul>
              </details>
            )}

            <div className="mt-6 max-h-72 overflow-auto bg-background p-4 text-xs leading-relaxed">
              {(status?.log ?? ["Загрузка..."]).map((l, i) => (
                <p key={i}>
                  <span className="text-primary">&gt;</span> {l}
                </p>
              ))}
            </div>
          </section>
        )}

        <p className="mt-8 text-xs text-muted-foreground">
          Первый запуск сборки в GitHub занимает 5–15 минут. Страницу можно закрыть и вернуться: задача продолжится, но
          исправления ИИ запускаются, пока страница открыта.
        </p>
      </div>
    </main>
  );
}
