import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  GhError,
  REPO_NAME,
  b64encode,
  bufToB64,
  dispatch,
  gh,
  ghRaw,
  getLogin,
  putFile,
  readText,
} from "./github.server";
import { GITIGNORE, PIPELINE_VERSION, PORTER_PY, WORKFLOW_YML } from "./porter-pipeline.server";
import { aiFix, type BuildError } from "./porter-ai.server";
import { MAX_ATTEMPTS, SOURCE_VERSIONS, type JobStatus } from "./porter-types";

const jobId = z.string().regex(/^job-[a-z0-9-]+$/);

async function ensureRepo(owner: string) {
  try {
    await gh(`repos/${owner}/${REPO_NAME}`);
  } catch (e) {
    if (!(e instanceof GhError && e.status === 404)) throw e;
    await gh("user/repos", {
      method: "POST",
      body: { name: REPO_NAME, private: true, auto_init: true, description: "Автоматический перенос модов Fabric" },
    });
  }
  const v = await readText(owner, ".porter/VERSION", "main").catch(() => null);
  if (v?.trim() !== PIPELINE_VERSION) {
    await putFile(owner, ".github/workflows/port.yml", "main", b64encode(WORKFLOW_YML), "Добавлен сценарий сборки");
    await putFile(owner, ".porter/porter.py", "main", b64encode(PORTER_PY), "Добавлен скрипт переноса");
    await putFile(owner, ".gitignore", "main", b64encode(GITIGNORE), "gitignore");
    await putFile(owner, ".porter/VERSION", "main", b64encode(PIPELINE_VERSION), "Версия сценария");
  }
}

export const startJob = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    z
      .object({
        fileB64: z.string().min(10).max(36_000_000),
        fileName: z.string().max(200),
        src: z.enum(SOURCE_VERSIONS),
        tgt: z.string().regex(/^[0-9]+(\.[0-9]+){1,2}(-[a-z0-9.]+)?$/i),
      })
      .parse(d),
  )
  .handler(async ({ data }) => {
    const owner = await getLogin();
    await ensureRepo(owner);
    const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const main = await gh<{ object: { sha: string } }>(`repos/${owner}/${REPO_NAME}/git/ref/heads/main`);
    await gh(`repos/${owner}/${REPO_NAME}/git/refs`, {
      method: "POST",
      body: { ref: `refs/heads/${id}`, sha: main.object.sha },
    });
    await putFile(owner, "input.jar", id, data.fileB64, `Загружен мод ${data.fileName}`);
    const status: JobStatus = {
      stage: "queued",
      attempt: 0,
      src: data.src,
      tgt: data.tgt,
      fileName: data.fileName,
      log: [`Мод ${data.fileName} загружен, жду запуска сборки`],
    };
    await putFile(owner, "status.json", id, b64encode(JSON.stringify(status, null, 1)), "status");
    await dispatch(owner, id, "prepare", data.src, data.tgt);
    return { jobId: id };
  });

async function loadStatus(owner: string, id: string): Promise<JobStatus> {
  const text = await readText(owner, "status.json", id);
  if (!text) throw new Error("Задача не найдена");
  return JSON.parse(text) as JobStatus;
}

export const getJob = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ jobId }).parse(d))
  .handler(async ({ data }) => {
    const owner = await getLogin();
    const status = await loadStatus(owner, data.jobId);
    const runs = await gh<{ workflow_runs: { status: string; conclusion: string | null; html_url: string }[] }>(
      `repos/${owner}/${REPO_NAME}/actions/runs?branch=${data.jobId}&per_page=1`,
    );
    const run = runs.workflow_runs[0];
    const runUrl = run?.html_url ?? null;
    if (run && run.status === "completed" && run.conclusion !== "success" && ["queued", "preparing", "remapping", "decompiling", "building"].includes(status.stage)) {
      // The workflow crashed before it could save its own status.
      status.stage = "error";
      status.message = "Сборка в GitHub завершилась с ошибкой. Подробности по ссылке на запуск.";
    }
    return { status, runUrl, maxAttempts: MAX_ATTEMPTS };
  });

export const fixJob = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ jobId }).parse(d))
  .handler(async ({ data }) => {
    const owner = await getLogin();
    const status = await loadStatus(owner, data.jobId);
    if (status.stage !== "build_failed" || status.attempt >= MAX_ATTEMPTS) return { ok: false };
    const errors: BuildError[] = status.errors ?? [];
    let paths = [...new Set(errors.map((e) => e.file).filter((f) => f.startsWith("project/") && f.endsWith(".java")))].slice(0, 6);
    if (paths.length === 0) paths = ["project/build.gradle", "project/src/main/resources/fabric.mod.json"];
    const save = async (s: JobStatus) =>
      putFile(owner, "status.json", data.jobId, b64encode(JSON.stringify(s, null, 1)), "status");

    status.stage = "fixing";
    status.log = [...(status.log ?? []), `ИИ исправляет ${paths.length} файл(ов)`];
    await save(status);

    const files = [];
    for (const p of paths) {
      const content = await readText(owner, p, data.jobId);
      if (content !== null) files.push({ path: p, content });
    }
    const relevant = errors.filter((e) => paths.includes(e.file) || e.file === "");
    let result;
    try {
      result = await aiFix({ src: status.src, tgt: status.tgt, errors: relevant, files });
    } catch (e) {
      console.error(e);
      status.stage = "error";
      status.message = "ИИ не смог обработать ошибки. Попробуй ещё раз позже.";
      await save(status);
      return { ok: false };
    }
    for (const f of result.files) {
      await putFile(owner, f.path, data.jobId, b64encode(f.content), `ИИ: исправлен ${f.path}`);
    }
    status.stage = "queued";
    status.attempt += 1;
    status.log = [...status.log, `ИИ изменил файлов: ${result.files.length}. ${result.notes}`.slice(0, 500)];
    await save(status);
    await dispatch(owner, data.jobId, "build", status.src, status.tgt);
    return { ok: true };
  });

export const downloadResult = createServerFn({ method: "POST" })
  .inputValidator((d) => z.object({ jobId, kind: z.enum(["jar", "source"]) }).parse(d))
  .handler(async ({ data }) => {
    const owner = await getLogin();
    const path =
      data.kind === "jar"
        ? `repos/${owner}/${REPO_NAME}/contents/output/mod.jar?ref=${data.jobId}`
        : `repos/${owner}/${REPO_NAME}/zipball/${data.jobId}`;
    const buf = await ghRaw(path);
    if (!buf) throw new Error("Файл не найден");
    return { b64: bufToB64(buf) };
  });
