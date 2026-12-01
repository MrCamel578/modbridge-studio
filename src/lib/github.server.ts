const GATEWAY_URL = "https://connector-gateway.lovable.dev/github";
export const REPO_NAME = "mc-mod-porter";

export class GhError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function headers(accept = "application/vnd.github+json"): Record<string, string> {
  const lovable = process.env["LOVABLE_API_KEY"];
  const gh = process.env["GITHUB_API_KEY"];
  if (!lovable || !gh) throw new Error("GitHub не подключён");
  return {
    Accept: accept,
    Authorization: `Bearer ${lovable}`,
    "X-Connection-Api-Key": gh,
    "Content-Type": "application/json",
  };
}

export async function gh<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${GATEWAY_URL}/${path}`, {
    method: init.method ?? "GET",
    headers: headers(),
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error(`GitHub ${init.method ?? "GET"} ${path} [${res.status}]: ${text}`);
    throw new GhError(res.status, `GitHub [${res.status}]: ${text.slice(0, 300)}`);
  }
  if (res.status === 204) return undefined as T;
  const t = await res.text();
  return (t ? JSON.parse(t) : undefined) as T;
}

export async function ghRaw(path: string): Promise<ArrayBuffer | null> {
  const res = await fetch(`${GATEWAY_URL}/${path}`, { headers: headers("application/vnd.github.raw") });
  if (res.status === 404) return null;
  if (!res.ok) throw new GhError(res.status, `GitHub [${res.status}]: ${(await res.text()).slice(0, 300)}`);
  return res.arrayBuffer();
}

export function b64encode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function bufToB64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

type FileInfo = { sha: string };

export async function getSha(owner: string, path: string, ref: string): Promise<string | null> {
  try {
    const f = await gh<FileInfo>(`repos/${owner}/${REPO_NAME}/contents/${path}?ref=${encodeURIComponent(ref)}`);
    return f.sha;
  } catch (e) {
    if (e instanceof GhError && e.status === 404) return null;
    throw e;
  }
}

export async function readText(owner: string, path: string, ref: string): Promise<string | null> {
  const buf = await ghRaw(`repos/${owner}/${REPO_NAME}/contents/${path}?ref=${encodeURIComponent(ref)}&t=${Date.now()}`);
  return buf ? new TextDecoder().decode(buf) : null;
}

export async function putFile(owner: string, path: string, branch: string, contentB64: string, message: string) {
  const sha = await getSha(owner, path, branch);
  await gh(`repos/${owner}/${REPO_NAME}/contents/${path}`, {
    method: "PUT",
    body: { message, content: contentB64, branch, ...(sha ? { sha } : {}) },
  });
}

export async function getLogin(): Promise<string> {
  const u = await gh<{ login: string }>("user");
  return u.login;
}

export async function dispatch(owner: string, branch: string, mode: string, src: string, tgt: string) {
  await gh(`repos/${owner}/${REPO_NAME}/actions/workflows/port.yml/dispatches`, {
    method: "POST",
    body: { ref: branch, inputs: { mode, src, tgt } },
  });
}
